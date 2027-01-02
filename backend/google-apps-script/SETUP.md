# Gmail relay setup for Nare Trading Signal Provider

This relay sends registration notifications, activation codes, and replacement activation codes from the administrator's Gmail account. It uses Apps Script MailApp, which only sends email; it does not read the Gmail inbox.

## 1. Create the Apps Script project

1. Sign in to Google as thatohatsi.monareng@gmail.com.
2. Open https://script.google.com/home/start.
3. Create a new standalone project and name it Nare Gmail Relay.
4. Open Code.gs, remove the starter function, and paste the contents of this folder's Code.gs.
5. Save the project.

## 2. Set a shared secret

Generate a strong random value of at least 64 characters using a password manager. Do not use your Gmail password.

1. In Apps Script, open Project Settings (gear icon).
2. Under Script Properties, click Add script property.
3. Property: RELAY_SECRET.
4. Value: paste the random secret you generated.
5. Save the property. Do not put the secret in the script source or GitHub.

You will use this exact same value in Cloudflare in step 4.

## 3. Authorize Gmail sending

1. Return to the Apps Script editor.
2. Select the function authorizeMailService.
3. Click Run.
4. Google will ask you to authorize the script to send email on your behalf. Review and allow the permission.
5. In the execution log, confirm that the function completed and reported the remaining daily recipient quota.

This only sends a permission check; it does not send an email.

## 4. Deploy the web app

1. Click Deploy → New deployment.
2. Select Web app as the deployment type.
3. Description: Nare Gmail Relay.
4. Execute as: Me (your administrator Gmail account).
5. Who has access: Anyone (including anonymous, if the UI offers that wording).
6. Click Deploy and approve any requested permissions.
7. Copy the Web app URL. It must end in /exec, not /dev.

The relay endpoint must be callable by Cloudflare without a Google sign-in. Its requests are authenticated by the high-entropy shared secret stored in Script Properties and Cloudflare Worker Secrets. Never share the /exec URL together with the secret.

## 5. Configure Cloudflare

Open Cloudflare → Workers & Pages → over5-digit-api → Settings → Variables and Secrets → Production.

Add these entries:

| Key | Value | Type |
|---|---|---|
| GMAIL_RELAY_URL | The Apps Script Web app URL ending in /exec | Variable |
| GMAIL_RELAY_SECRET | The same random secret saved as RELAY_SECRET in Apps Script | Secret |
| ADMIN_PASSWORD | Your own strong administrator password | Secret |

The administrator email thatohatsi.monareng@gmail.com is already present in the project configuration. Keep it unchanged unless you deliberately move administrator access to another address.

Click Add variable and deploy after entering the values.

## 6. Test it

After the Cloudflare Worker has deployed, use the registration page to create a test account with an email address you control. Check that the administrator Gmail inbox receives the registration notification. Then approve the test registration and confirm that the same account receives its one-time activation code.

If email delivery fails, check Apps Script → Executions for the error and confirm that the /exec URL and shared secret match exactly in both places.

## Security notes

- Never put Gmail passwords, the relay shared secret, or Cloudflare Worker Secrets in GitHub or chat.
- The web app must execute as the administrator (Me) so emails are sent from that Gmail account.
- The web app needs anonymous access so Cloudflare can call it server-to-server; the shared secret prevents untrusted callers from using the mail relay.
- The activation code is emailed to the approved registered email address, is valid for 30 minutes, and can be used only once.
- Personal Gmail accounts have a daily Apps Script email recipient quota. Google can change quotas, and sending stops when the quota is exhausted. See https://developers.google.com/apps-script/guides/services/quotas.