import { useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { SensitiveInput } from "@cloudflare/kumo/components/sensitive-input";
import { apiFetch, parseApiResponse } from "emdash/plugin-utils";

interface SettingsResponse {
  appId: string;
  userMailboxId: string;
  senderName: string;
  hasAppSecret: boolean;
  isAuthorized: boolean;
  scopes: string[];
}

interface OAuthUrlResponse {
  authorizationUrl: string;
  redirectUri: string;
  state: string;
  scopes: string[];
}

interface EmailSettingsResponse {
  available: boolean;
  providers: Array<{ pluginId: string }>;
  selectedProviderId: string | null;
  middleware: {
    beforeSend: string[];
    afterSend: string[];
  };
}

interface EmailTestResponse {
  success: boolean;
  message: string;
}

const PLUGIN_ID = "larksuite-email";
const EMAIL_DELIVER_HOOK = "email:deliver";
const API_BASE = "/_emdash/api/plugins/larksuite-email";
const SETTINGS_ENDPOINT = `${API_BASE}/settings`;
const OAUTH_URL_ENDPOINT = `${API_BASE}/oauth-url`;
const OAUTH_CALLBACK_ENDPOINT = `${API_BASE}/oauth-callback`;
const TEST_EMAIL_ENDPOINT = `${API_BASE}/test-email`;
const EMAIL_SETTINGS_ENDPOINT = "/_emdash/api/settings/email";
const EMAIL_PROVIDER_ENDPOINT = `/_emdash/api/admin/hooks/exclusive/${EMAIL_DELIVER_HOOK}`;

function getRedirectUri(): string {
  return `${window.location.origin}${window.location.pathname}`;
}

function getOAuthParams(): { code: string; state: string } | { error: string; description: string } | null {
  const params = new URLSearchParams(window.location.search);
  const error = params.get("error");
  if (error) {
    return {
      error,
      description: params.get("error_description") ?? "",
    };
  }

  const code = params.get("code");
  const state = params.get("state");
  if (!code || !state) return null;
  return { code, state };
}

function clearOAuthParams(): void {
  const url = new URL(window.location.href);
  for (const key of ["code", "state", "error", "error_description"]) {
    url.searchParams.delete(key);
  }
  window.history.replaceState({}, "", url.toString());
}

function FieldGroup({ children }: { children: ReactNode }) {
  return <div style={{ display: "grid", gap: 16 }}>{children}</div>;
}

function Section({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <section
      style={{
        display: "grid",
        gap: 18,
        border: "1px solid var(--color-kumo-line)",
        borderRadius: 8,
        background: "var(--color-kumo-elevated)",
        padding: 20,
      }}
    >
      <div style={{ display: "grid", gap: 4 }}>
        <h2 style={{ margin: 0, fontSize: 15, fontWeight: 650, color: "var(--text-color-kumo-default)" }}>
          {title}
        </h2>
        {description ? (
          <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5, color: "var(--text-color-kumo-subtle)" }}>
            {description}
          </p>
        ) : null}
      </div>
      {children}
    </section>
  );
}

function Notice({
  tone,
  children,
}: {
  tone: "error" | "success" | "info";
  children: ReactNode;
}) {
  const color =
    tone === "error"
      ? "var(--text-color-kumo-danger)"
      : tone === "success"
        ? "var(--text-color-kumo-success)"
        : "var(--text-color-kumo-subtle)";

  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        border: "1px solid var(--color-kumo-line)",
        borderRadius: 8,
        padding: "10px 12px",
        color,
        background: "var(--color-kumo-base)",
        fontSize: 13,
        lineHeight: 1.45,
      }}
    >
      <span>{children}</span>
    </div>
  );
}

function LarkSuiteMailSettings() {
  const [appId, setAppId] = useState("");
  const [appSecret, setAppSecret] = useState("");
  const [userMailboxId, setUserMailboxId] = useState("");
  const [senderName, setSenderName] = useState("");
  const [hasAppSecret, setHasAppSecret] = useState(false);
  const [isAuthorized, setIsAuthorized] = useState(false);
  const [scopes, setScopes] = useState<string[]>([]);
  const [redirectUri, setRedirectUri] = useState("");
  const [emailProviders, setEmailProviders] = useState<string[]>([]);
  const [selectedEmailProviderId, setSelectedEmailProviderId] = useState<string | null>(null);
  const [testRecipient, setTestRecipient] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [authorizing, setAuthorizing] = useState(false);
  const [exchanging, setExchanging] = useState(false);
  const [copying, setCopying] = useState(false);
  const [selectingProvider, setSelectingProvider] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const handledOAuthRef = useRef(false);

  const canStartOAuth = useMemo(
    () => appId.trim() !== "" && userMailboxId.trim() !== "" && (hasAppSecret || appSecret.trim() !== ""),
    [appId, appSecret, hasAppSecret, userMailboxId],
  );
  const isSelectedEmailProvider = selectedEmailProviderId === PLUGIN_ID;
  const isRegisteredEmailProvider = emailProviders.includes(PLUGIN_ID);

  function applySettings(settings: SettingsResponse) {
    setAppId(settings.appId);
    setUserMailboxId(settings.userMailboxId);
    setSenderName(settings.senderName);
    setHasAppSecret(settings.hasAppSecret);
    setIsAuthorized(settings.isAuthorized);
    setScopes(settings.scopes);
  }

  function applyEmailSettings(settings: EmailSettingsResponse) {
    setEmailProviders(settings.providers.map((provider) => provider.pluginId));
    setSelectedEmailProviderId(settings.selectedProviderId);
  }

  async function loadEmailSettings() {
    const settings = await parseApiResponse<EmailSettingsResponse>(
      await apiFetch(EMAIL_SETTINGS_ENDPOINT),
      "Failed to load EmDash email settings",
    );
    applyEmailSettings(settings);
    return settings;
  }

  useEffect(() => {
    setRedirectUri(getRedirectUri());
  }, []);

  useEffect(() => {
    let cancelled = false;

    async function loadSettings() {
      setLoading(true);
      setError("");
      try {
        const [settings, emailSettings] = await Promise.all([
          parseApiResponse<SettingsResponse>(
            await apiFetch(SETTINGS_ENDPOINT),
            "Failed to load LarkSuite Mail settings",
          ),
          parseApiResponse<EmailSettingsResponse>(
            await apiFetch(EMAIL_SETTINGS_ENDPOINT),
            "Failed to load EmDash email settings",
          ),
        ]);
        if (!cancelled) {
          applySettings(settings);
          applyEmailSettings(emailSettings);
        }
      } catch (loadError) {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : "Failed to load settings.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    void loadSettings();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!redirectUri || handledOAuthRef.current) return;
    const params = getOAuthParams();
    if (!params) return;

    handledOAuthRef.current = true;
    if ("error" in params) {
      setError(params.description ? `${params.error}: ${params.description}` : params.error);
      clearOAuthParams();
      return;
    }

    const code = params.code;
    const state = params.state;

    async function exchangeCode() {
      setExchanging(true);
      setError("");
      setNotice("");
      try {
        const settings = await parseApiResponse<SettingsResponse>(
          await apiFetch(OAUTH_CALLBACK_ENDPOINT, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              code,
              state,
              redirectUri,
            }),
          }),
          "Failed to authorize LarkSuite Mail",
        );
        applySettings(settings);
        setNotice("LarkSuite authorization completed.");
        clearOAuthParams();
      } catch (exchangeError) {
        setError(exchangeError instanceof Error ? exchangeError.message : "Failed to authorize LarkSuite Mail.");
      } finally {
        setExchanging(false);
      }
    }

    void exchangeCode();
  }, [redirectUri]);

  async function saveSettings(showNotice = true): Promise<SettingsResponse> {
    setSaving(true);
    setError("");
    setNotice("");

    try {
      const settings = await parseApiResponse<SettingsResponse>(
        await apiFetch(SETTINGS_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            appId,
            appSecret,
            userMailboxId,
            senderName,
          }),
        }),
        "Failed to save LarkSuite Mail settings",
      );

      applySettings(settings);
      setAppSecret("");
      if (showNotice) setNotice("LarkSuite Mail settings saved.");
      return settings;
    } catch (saveError) {
      const message = saveError instanceof Error ? saveError.message : "Failed to save settings.";
      setError(message);
      throw saveError;
    } finally {
      setSaving(false);
    }
  }

  async function saveFromSubmit(event: { preventDefault(): void }) {
    event.preventDefault();
    await saveSettings();
  }

  async function startOAuth() {
    if (!redirectUri) return;
    setAuthorizing(true);
    setError("");
    setNotice("");

    try {
      await saveSettings(false);
      const response = await parseApiResponse<OAuthUrlResponse>(
        await apiFetch(OAUTH_URL_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ redirectUri }),
        }),
        "Failed to create LarkSuite authorization URL",
      );
      window.location.assign(response.authorizationUrl);
    } catch (oauthError) {
      setAuthorizing(false);
      setError(oauthError instanceof Error ? oauthError.message : "Failed to start LarkSuite authorization.");
    }
  }

  async function selectEmailProvider() {
    setSelectingProvider(true);
    setError("");
    setNotice("");

    try {
      await parseApiResponse(
        await apiFetch(EMAIL_PROVIDER_ENDPOINT, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pluginId: PLUGIN_ID }),
        }),
        "Failed to select LarkSuite Mail as email provider",
      );
      await loadEmailSettings();
      setNotice("LarkSuite Mail selected as the EmDash email provider.");
    } catch (selectError) {
      setError(selectError instanceof Error ? selectError.message : "Failed to select email provider.");
    } finally {
      setSelectingProvider(false);
    }
  }

  async function sendTestEmail() {
    setSendingTest(true);
    setError("");
    setNotice("");

    try {
      const response = await parseApiResponse<EmailTestResponse>(
        await apiFetch(TEST_EMAIL_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ to: testRecipient }),
        }),
        "Failed to send test email",
      );
      setNotice(response.message);
    } catch (testError) {
      setError(testError instanceof Error ? testError.message : "Failed to send test email.");
    } finally {
      setSendingTest(false);
    }
  }

  async function copyRedirectUri() {
    setCopying(true);
    try {
      await navigator.clipboard.writeText(redirectUri);
      setNotice("Redirect URL copied.");
    } catch {
      setError("Failed to copy redirect URL.");
    } finally {
      setCopying(false);
    }
  }

  return (
    <main
      style={{
        width: "min(100%, 960px)",
        padding: 24,
        color: "var(--text-color-kumo-default)",
      }}
    >
      <div style={{ display: "grid", gap: 22 }}>
        <header style={{ display: "flex", justifyContent: "space-between", gap: 16, alignItems: "flex-start" }}>
          <div style={{ display: "grid", gap: 6 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <h1 style={{ fontSize: 24, fontWeight: 700, margin: 0 }}>LarkSuite Mail</h1>
            </div>
            <p style={{ margin: 0, maxWidth: 660, color: "var(--text-color-kumo-subtle)", lineHeight: 1.55 }}>
              Send EmDash system mail through LarkSuite Mail with a user OAuth token.
            </p>
          </div>
          <Badge variant={isAuthorized ? "success" : "warning"} appearance="dot">
            {isAuthorized ? "Authorized" : "OAuth required"}
          </Badge>
        </header>

        {error ? <Notice tone="error">{error}</Notice> : null}
        {notice ? <Notice tone="success">{notice}</Notice> : null}
        {exchanging ? <Notice tone="info">Completing LarkSuite authorization...</Notice> : null}

        {loading ? (
          <Section title="Loading">
            <p style={{ margin: 0, color: "var(--text-color-kumo-subtle)" }}>Loading settings...</p>
          </Section>
        ) : (
          <form onSubmit={saveFromSubmit} style={{ display: "grid", gap: 18 }}>
            <Section
              title="Application"
              description="Create an internal LarkSuite app, enable the mail send permission, and paste the app credentials here."
            >
              <FieldGroup>
                <Input
                  label="App ID"
                  value={appId}
                  onChange={(event: ChangeEvent<HTMLInputElement>) => setAppId(event.target.value)}
                  required
                  autoComplete="off"
                />
                <SensitiveInput
                  label="App Secret"
                  value={appSecret}
                  onValueChange={setAppSecret}
                  placeholder={hasAppSecret ? "Stored. Enter a new value to replace it." : ""}
                  required={!hasAppSecret}
                  autoComplete="off"
                />
              </FieldGroup>
            </Section>

            <Section
              title="Sender mailbox"
              description="Use the exact mailbox or alias that should appear as the sender."
            >
              <FieldGroup>
                <Input
                  label="Sender mailbox ID"
                  value={userMailboxId}
                  onChange={(event: ChangeEvent<HTMLInputElement>) => setUserMailboxId(event.target.value)}
                  placeholder="contact@example.com"
                  required
                  autoComplete="off"
                />
                <Input
                  label="Sender Name"
                  value={senderName}
                  onChange={(event: ChangeEvent<HTMLInputElement>) => setSenderName(event.target.value)}
                  autoComplete="off"
                />
              </FieldGroup>
            </Section>

            <Section
              title="EmDash provider"
              description="Dev mode also registers the built-in dev console provider. Select LarkSuite Mail so EmDash system email uses this transport."
            >
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {emailProviders.map((providerId) => (
                  <Badge key={providerId} variant={providerId === selectedEmailProviderId ? "success" : "outline"}>
                    {providerId}
                  </Badge>
                ))}
                {emailProviders.length === 0 ? <Badge variant="warning">No providers</Badge> : null}
              </div>

              <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                <Button
                  type="button"
                  variant={isSelectedEmailProvider ? "secondary" : "primary"}
                  onClick={selectEmailProvider}
                  loading={selectingProvider}
                  disabled={!isRegisteredEmailProvider || selectingProvider}
                >
                  {isSelectedEmailProvider ? "Selected as provider" : "Use LarkSuite Mail"}
                </Button>
              </div>

              <div
                style={{
                  display: "grid",
                  gap: 12,
                  gridTemplateColumns: "minmax(0, 1fr) auto",
                  alignItems: "end",
                }}
              >
                <Input
                  label="Test recipient"
                  value={testRecipient}
                  onChange={(event: ChangeEvent<HTMLInputElement>) => setTestRecipient(event.target.value)}
                  placeholder="you@example.com"
                  type="email"
                  autoComplete="email"
                />
                <Button
                  type="button"
                  variant="secondary"
                  onClick={sendTestEmail}
                  loading={sendingTest}
                  disabled={!isAuthorized || !testRecipient.trim() || sendingTest}
                >
                  Send test
                </Button>
              </div>
            </Section>

            <Section
              title="OAuth"
              description="Register this redirect URL in the Lark Developer Console, then authorize the sending user."
            >
              <div
                style={{
                  display: "grid",
                  gap: 12,
                  gridTemplateColumns: "minmax(0, 1fr) auto",
                  alignItems: "end",
                }}
              >
                <Input label="Redirect URL" value={redirectUri} readOnly aria-readonly="true" />
                <Button
                  type="button"
                  variant="secondary"
                  onClick={copyRedirectUri}
                  loading={copying}
                  disabled={!redirectUri}
                >
                  Copy
                </Button>
              </div>

              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                {scopes.map((scope) => (
                  <Badge key={scope} variant="outline">
                    {scope}
                  </Badge>
                ))}
              </div>

              <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                <Button type="submit" variant="secondary" loading={saving} disabled={saving || authorizing}>
                  Save settings
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  onClick={startOAuth}
                  loading={authorizing}
                  disabled={!canStartOAuth || saving || authorizing}
                >
                  Authorize with LarkSuite
                </Button>
              </div>
            </Section>
          </form>
        )}
      </div>
    </main>
  );
}

export const pages = {
  "/settings": LarkSuiteMailSettings,
};
