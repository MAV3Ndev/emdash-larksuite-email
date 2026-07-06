# @mav3ndev/emdash-larksuite-email

LarkSuite Mail transport plugin for EmDash.

## Install

```sh
npm install @mav3ndev/emdash-larksuite-email
```

```ts
import { larkSuiteEmail } from "@mav3ndev/emdash-larksuite-email";

emdash({
  plugins: [larkSuiteEmail()],
});
```

Open the EmDash admin page at `LarkSuite Mail`, save the LarkSuite app credentials, copy the redirect URL into the Lark developer console, then authorize the sending mailbox.

The plugin registers as an exclusive `email:deliver` provider. After authorization, select it in the EmDash email provider settings and send a test email from the plugin admin page.
