import { definePlugin, PluginRouteError } from "emdash";
import type { PluginContext, PluginDescriptor, ResolvedPlugin, RouteContext } from "emdash";
import type { EmailDeliverEvent } from "emdash/plugin";

const PACKAGE_NAME = "@mav3ndev/emdash-larksuite-email";
const PLUGIN_ID = "larksuite-email";
const PLUGIN_VERSION = "0.1.0";
const API_BASE = "https://open.larksuite.com";
const OAUTH_AUTHORIZE_BASE = "https://accounts.larksuite.com/open-apis/authen/v1/authorize";
const OAUTH_TOKEN_ENDPOINT = `${API_BASE}/open-apis/authen/v2/oauth/token`;
const OAUTH_SCOPES = ["offline_access", "mail:user_mailbox.message:send"] as const;
const SETTINGS_PREFIX = "settings:";
const REFRESH_TOKEN_KEY = "state:user_refresh_token";
const OAUTH_STATE_KEY = "state:oauth_state";
const OAUTH_REDIRECT_URI_KEY = "state:oauth_redirect_uri";

interface LarkOAuthTokenResponse {
  code: number;
  msg: string;
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  refresh_expires_in?: number;
  token_type?: string;
  scope?: string;
}

interface LarkOAuthTokenData {
  access_token: string;
  refresh_token: string;
  expires_in?: number;
  refresh_expires_in?: number;
  token_type?: string;
  scope?: string;
}

interface LarkSendMessageResponse {
  code: number;
  msg: string;
  data?: {
    message_id?: string;
    thread_id?: string;
  };
}

interface LarkSuiteDeliveryResult {
  messageId?: string;
  threadId?: string;
}

function getHttp(ctx: PluginContext) {
  if (!ctx.http) {
    throw new Error("[larksuite-email] network access is not available.");
  }
  return ctx.http;
}

function assertNonEmptySetting(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`[larksuite-email] ${name} is not configured.`);
  }
  return value.trim();
}

async function getSetting(ctx: PluginContext, key: string): Promise<string> {
  return assertNonEmptySetting(await ctx.kv.get(`${SETTINGS_PREFIX}${key}`), key);
}

async function readJson<T>(response: Response, operation: string): Promise<T> {
  const body = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new Error(`[larksuite-email] ${operation} returned non-JSON response: ${body}`);
  }
  return parsed as T;
}

function assertLarkSuccess(response: { code: number; msg: string }, operation: string): void {
  if (response.code !== 0) {
    throw new Error(
      `[larksuite-email] ${operation} failed: ${response.code} ${response.msg}. Response: ${JSON.stringify(response)}`,
    );
  }
}

function assertHeaderSafe(value: string, name: string): string {
  if (/[\r\n]/.test(value)) {
    throw new Error(`[larksuite-email] ${name} must not contain line breaks.`);
  }
  return value;
}

function base64EncodeUtf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

function base64UrlEncodeUtf8(value: string): string {
  return base64EncodeUtf8(value).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function wrapBase64(value: string): string {
  return value.match(/.{1,76}/g)?.join("\r\n") ?? "";
}

function encodeMimeHeader(value: string, name: string): string {
  const safeValue = assertHeaderSafe(value, name);
  if (/^[\x20-\x7e]*$/.test(safeValue)) return safeValue;

  const chunks: string[] = [];
  let chunk = "";
  for (const char of safeValue) {
    const candidate = `${chunk}${char}`;
    if (chunk && base64EncodeUtf8(candidate).length > 48) {
      chunks.push(`=?UTF-8?B?${base64EncodeUtf8(chunk)}?=`);
      chunk = char;
    } else {
      chunk = candidate;
    }
  }
  if (chunk) chunks.push(`=?UTF-8?B?${base64EncodeUtf8(chunk)}?=`);

  return chunks.join("\r\n ");
}

function assertEmailAddress(value: string, name: string): string {
  const email = assertHeaderSafe(value.trim(), name);
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) {
    throw new Error(`[larksuite-email] ${name} must be an email address.`);
  }
  return email;
}

async function exchangeOAuthToken(ctx: PluginContext, input: Record<string, string>): Promise<LarkOAuthTokenData> {
  const response = await getHttp(ctx).fetch(OAUTH_TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    throw new Error(`[larksuite-email] OAuth token request failed with HTTP ${response.status}.`);
  }

  const result = await readJson<LarkOAuthTokenResponse>(response, "OAuth token request");
  assertLarkSuccess(result, "OAuth token request");
  if (!result.access_token || !result.refresh_token) {
    const keys = Object.keys(result).sort().join(", ");
    throw new Error(
      `[larksuite-email] OAuth token response did not include top-level access_token and refresh_token. Response keys: ${keys}`,
    );
  }

  return {
    access_token: result.access_token,
    refresh_token: result.refresh_token,
    expires_in: result.expires_in,
    refresh_expires_in: result.refresh_expires_in,
    token_type: result.token_type,
    scope: result.scope,
  };
}

async function refreshUserAccessToken(ctx: PluginContext, appId: string, appSecret: string): Promise<string> {
  const refreshToken = assertNonEmptySetting(await ctx.kv.get(REFRESH_TOKEN_KEY), "OAuth refresh token");
  const result = await exchangeOAuthToken(ctx, {
    grant_type: "refresh_token",
    client_id: appId,
    client_secret: appSecret,
    refresh_token: refreshToken,
  });

  await ctx.kv.set(REFRESH_TOKEN_KEY, result.refresh_token);
  return result.access_token;
}

function getSenderMailboxAddress(userMailboxId: string): string {
  const email = assertEmailAddress(userMailboxId, "sender mailbox ID");
  if (/[/?#]/.test(email)) {
    throw new Error("[larksuite-email] sender mailbox ID must not contain URL path delimiters.");
  }
  return email;
}

function formatAddress(email: string, name: string): string {
  if (!name) return email;
  return `${encodeMimeHeader(name, "sender name")} <${email}>`;
}

function createRawEmail(input: {
  from: string;
  fromName: string;
  to: string;
  subject: string;
  text: string;
  html?: string;
}): string {
  const to = assertEmailAddress(input.to, "recipient");
  const subject = encodeMimeHeader(input.subject, "subject");
  const from = formatAddress(input.from, input.fromName);
  const messageIdDomain = input.from.slice(input.from.indexOf("@") + 1);
  const headers = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${crypto.randomUUID()}@${messageIdDomain}>`,
    "MIME-Version: 1.0",
  ];

  if (!input.html) {
    return [
      ...headers,
      'Content-Type: text/plain; charset="UTF-8"',
      "Content-Transfer-Encoding: base64",
      "",
      wrapBase64(base64EncodeUtf8(input.text)),
      "",
    ].join("\r\n");
  }

  const boundary = `emdash-${crypto.randomUUID()}`;
  return [
    ...headers,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(base64EncodeUtf8(input.text)),
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    wrapBase64(base64EncodeUtf8(input.html)),
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

async function deliverWithLarkSuite(
  event: EmailDeliverEvent,
  ctx: PluginContext,
): Promise<LarkSuiteDeliveryResult> {
  const appId = await getSetting(ctx, "app_id");
  const appSecret = await getSetting(ctx, "app_secret");
  const userMailboxId = getSenderMailboxAddress(await getSetting(ctx, "user_mailbox_id"));
  const senderName = (await ctx.kv.get<string>(`${SETTINGS_PREFIX}sender_name`))?.trim() ?? "";

  const userAccessToken = await refreshUserAccessToken(ctx, appId, appSecret);
  const { message } = event;
  const rawEmail = createRawEmail({
    from: userMailboxId,
    fromName: senderName,
    to: message.to,
    subject: message.subject,
    text: message.text,
    html: message.html,
  });

  const payload = {
    raw: base64UrlEncodeUtf8(rawEmail),
  };

  const response = await getHttp(ctx).fetch(
    `${API_BASE}/open-apis/mail/v1/user_mailboxes/${userMailboxId}/messages/send`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${userAccessToken}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(payload),
    },
  );
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`[larksuite-email] send raw message failed with HTTP ${response.status}: ${body}`);
  }

  const result = await readJson<LarkSendMessageResponse>(response, "send raw message");
  assertLarkSuccess(result, "send raw message");

  ctx.log.info("email delivered via LarkSuite Mail", {
    to: message.to,
    subject: message.subject,
    messageId: result.data?.message_id,
    threadId: result.data?.thread_id,
  });

  return {
    messageId: result.data?.message_id,
    threadId: result.data?.thread_id,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw PluginRouteError.badRequest("Request body must be an object.");
  }
  return value as Record<string, unknown>;
}

function getInputString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  return typeof value === "string" ? value.trim() : "";
}

async function handleSettingsGet(ctx: RouteContext): Promise<Record<string, unknown>> {
  const [appId, appSecret, userRefreshToken, userMailboxId, senderName] = await Promise.all([
    ctx.kv.get<string>(`${SETTINGS_PREFIX}app_id`),
    ctx.kv.get<string>(`${SETTINGS_PREFIX}app_secret`),
    ctx.kv.get<string>(REFRESH_TOKEN_KEY),
    ctx.kv.get<string>(`${SETTINGS_PREFIX}user_mailbox_id`),
    ctx.kv.get<string>(`${SETTINGS_PREFIX}sender_name`),
  ]);

  return {
    appId: appId ?? "",
    userMailboxId: userMailboxId ?? "",
    senderName: senderName ?? "",
    hasAppSecret: typeof appSecret === "string" && appSecret.length > 0,
    isAuthorized: typeof userRefreshToken === "string" && userRefreshToken.length > 0,
    scopes: [...OAUTH_SCOPES],
  };
}

async function handleSettingsPost(ctx: RouteContext): Promise<Record<string, unknown>> {
  const input = asRecord(ctx.input);
  const appId = getInputString(input, "appId");
  const appSecret = getInputString(input, "appSecret");
  const userMailboxId = getInputString(input, "userMailboxId");
  const senderName = getInputString(input, "senderName");

  if (!appId) throw PluginRouteError.badRequest("App ID is required.");
  if (!userMailboxId) throw PluginRouteError.badRequest("User mailbox ID is required.");

  const existingAppSecret = await ctx.kv.get<string>(`${SETTINGS_PREFIX}app_secret`);

  if (!appSecret && !existingAppSecret) throw PluginRouteError.badRequest("App secret is required.");

  await Promise.all([
    ctx.kv.set(`${SETTINGS_PREFIX}app_id`, appId),
    ctx.kv.set(`${SETTINGS_PREFIX}user_mailbox_id`, getSenderMailboxAddress(userMailboxId)),
    senderName
      ? ctx.kv.set(`${SETTINGS_PREFIX}sender_name`, senderName)
      : ctx.kv.delete(`${SETTINGS_PREFIX}sender_name`),
    appSecret ? ctx.kv.set(`${SETTINGS_PREFIX}app_secret`, appSecret) : Promise.resolve(),
  ]);

  return handleSettingsGet(ctx);
}

function getRequiredInputString(input: Record<string, unknown>, key: string): string {
  const value = getInputString(input, key);
  if (!value) throw PluginRouteError.badRequest(`${key} is required.`);
  return value;
}

function createOAuthState(): string {
  return crypto.randomUUID();
}

async function handleOAuthUrlPost(ctx: RouteContext): Promise<Record<string, unknown>> {
  const input = asRecord(ctx.input);
  const redirectUri = getRequiredInputString(input, "redirectUri");
  const appId = await getSetting(ctx, "app_id");
  await getSetting(ctx, "app_secret");

  const state = createOAuthState();
  await Promise.all([
    ctx.kv.set(OAUTH_STATE_KEY, state),
    ctx.kv.set(OAUTH_REDIRECT_URI_KEY, redirectUri),
  ]);

  const authorizationUrl = new URL(OAUTH_AUTHORIZE_BASE);
  authorizationUrl.searchParams.set("client_id", appId);
  authorizationUrl.searchParams.set("redirect_uri", redirectUri);
  authorizationUrl.searchParams.set("response_type", "code");
  authorizationUrl.searchParams.set("scope", OAUTH_SCOPES.join(" "));
  authorizationUrl.searchParams.set("state", state);

  return {
    authorizationUrl: authorizationUrl.toString(),
    redirectUri,
    state,
    scopes: [...OAUTH_SCOPES],
  };
}

async function handleOAuthCallbackPost(ctx: RouteContext): Promise<Record<string, unknown>> {
  const input = asRecord(ctx.input);
  const code = getRequiredInputString(input, "code");
  const state = getRequiredInputString(input, "state");
  const redirectUri = getRequiredInputString(input, "redirectUri");

  const [expectedState, expectedRedirectUri, appId, appSecret] = await Promise.all([
    ctx.kv.get<string>(OAUTH_STATE_KEY),
    ctx.kv.get<string>(OAUTH_REDIRECT_URI_KEY),
    getSetting(ctx, "app_id"),
    getSetting(ctx, "app_secret"),
  ]);

  if (!expectedState || state !== expectedState) {
    throw PluginRouteError.badRequest("OAuth state is invalid or expired.");
  }
  if (!expectedRedirectUri || redirectUri !== expectedRedirectUri) {
    throw PluginRouteError.badRequest("OAuth redirect URI does not match the authorization request.");
  }

  let result: LarkOAuthTokenData;
  try {
    result = await exchangeOAuthToken(ctx, {
      grant_type: "authorization_code",
      client_id: appId,
      client_secret: appSecret,
      code,
      redirect_uri: redirectUri,
    });
  } catch (error) {
    throw PluginRouteError.badRequest(
      error instanceof Error ? error.message : "LarkSuite OAuth token exchange failed.",
    );
  }

  await Promise.all([
    ctx.kv.set(REFRESH_TOKEN_KEY, result.refresh_token),
    ctx.kv.delete(OAUTH_STATE_KEY),
    ctx.kv.delete(OAUTH_REDIRECT_URI_KEY),
  ]);

  return handleSettingsGet(ctx);
}

async function handleTestEmailPost(ctx: RouteContext): Promise<Record<string, unknown>> {
  const input = asRecord(ctx.input);
  const to = getRequiredInputString(input, "to");
  const siteName = ctx.site.name || "EmDash";

  try {
    const result = await deliverWithLarkSuite(
      {
        source: `${PLUGIN_ID}:admin-test`,
        message: {
          to,
          subject: `Test email from ${siteName}`,
          text: `This is a test email from ${siteName}.\n\nIf you received this, LarkSuite Mail is working correctly.`,
        },
      },
      ctx,
    );

    return {
      success: true,
      message: `Test email sent to ${to}`,
      ...result,
    };
  } catch (error) {
    throw PluginRouteError.badRequest(
      error instanceof Error ? error.message : "LarkSuite Mail test email failed.",
    );
  }
}

export function createPlugin(): ResolvedPlugin {
  return definePlugin({
    id: PLUGIN_ID,
    version: PLUGIN_VERSION,
    capabilities: ["hooks.email-transport:register", "network:request"],
    allowedHosts: ["open.larksuite.com"],
    hooks: {
      "email:deliver": {
        exclusive: true,
        handler: async (event, ctx) => {
          await deliverWithLarkSuite(event, ctx);
        },
      },
    },
    routes: {
      settings: {
        handler: async (ctx) => {
          if (ctx.request.method === "GET") return handleSettingsGet(ctx);
          if (ctx.request.method === "POST") return handleSettingsPost(ctx);
          throw PluginRouteError.badRequest("Unsupported method.");
        },
      },
      "oauth-url": {
        handler: async (ctx) => {
          if (ctx.request.method === "POST") return handleOAuthUrlPost(ctx);
          throw PluginRouteError.badRequest("Unsupported method.");
        },
      },
      "oauth-callback": {
        handler: async (ctx) => {
          if (ctx.request.method === "POST") return handleOAuthCallbackPost(ctx);
          throw PluginRouteError.badRequest("Unsupported method.");
        },
      },
      "test-email": {
        handler: async (ctx) => {
          if (ctx.request.method === "POST") return handleTestEmailPost(ctx);
          throw PluginRouteError.badRequest("Unsupported method.");
        },
      },
    },
    admin: {
      pages: [{ path: "/settings", label: "LarkSuite Mail", icon: "mail" }],
    },
  });
}

export function larkSuiteEmail(): PluginDescriptor {
  return {
    id: PLUGIN_ID,
    version: PLUGIN_VERSION,
    format: "native",
    entrypoint: PACKAGE_NAME,
    adminEntry: `${PACKAGE_NAME}/admin`,
  };
}
