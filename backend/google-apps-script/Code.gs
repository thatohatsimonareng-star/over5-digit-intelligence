/**
 * Nare Trading Signal Provider — Gmail email relay
 *
 * Deploy this Apps Script as a Web App:
 *   Execute as: Me
 *   Who has access: Anyone (including anonymous)
 *
 * Then set Script Property RELAY_SECRET to the same random 64+ character
 * secret configured in Cloudflare as GMAIL_RELAY_SECRET.
 *
 * This script sends only one recipient per request and does not read Gmail.
 */

function doGet() {
  return jsonOutput_({
    ok: true,
    service: "nare-gmail-relay",
    message: "Gmail relay is available."
  });
}

function doPost(event) {
  try {
    var properties = PropertiesService.getScriptProperties();
    var expectedSecret = properties.getProperty("RELAY_SECRET");
    if (!expectedSecret || expectedSecret.length < 40) {
      return jsonOutput_({ ok: false, error: "Gmail relay secret is not configured." });
    }

    var raw = event && event.postData && event.postData.contents;
    if (!raw || raw.length > 30000) {
      return jsonOutput_({ ok: false, error: "Invalid or oversized request." });
    }

    var payload;
    try {
      payload = JSON.parse(raw);
    } catch (parseError) {
      return jsonOutput_({ ok: false, error: "Request must contain valid JSON." });
    }

    if (!payload || !constantTimeEqual_(String(payload.secret || ""), expectedSecret)) {
      return jsonOutput_({ ok: false, error: "Unauthorized." });
    }

    var to = String(payload.to || "").trim().toLowerCase();
    var subject = String(payload.subject || "").replace(/[\r\n]+/g, " ").trim().slice(0, 180);
    var html = String(payload.html || "");
    var replyTo = String(payload.replyTo || "").trim();

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to) || to.length > 254) {
      return jsonOutput_({ ok: false, error: "A valid single recipient email is required." });
    }
    if (!subject || !html || html.length > 20000) {
      return jsonOutput_({ ok: false, error: "Email subject or message is missing or too long." });
    }

    var quota = MailApp.getRemainingDailyQuota();
    if (quota < 1) {
      return jsonOutput_({ ok: false, error: "The Gmail daily email sending quota has been reached." });
    }

    var plainText = html
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<\/(p|div|h[1-6]|li|br)>/gi, "\n")
      .replace(/<[^>]*>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    var options = {
      to: to,
      subject: subject,
      body: plainText || "Nare Trading Signal Provider notification.",
      htmlBody: html,
      name: "Nare Trading Signal Provider"
    };
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(replyTo) && replyTo.length <= 254) {
      options.replyTo = replyTo;
    }

    MailApp.sendEmail(options);

    return jsonOutput_({
      ok: true,
      message: "Email sent.",
      remainingDailyRecipients: MailApp.getRemainingDailyQuota()
    });
  } catch (error) {
    console.error("Nare Gmail relay error: " + String(error && error.message || error));
    return jsonOutput_({
      ok: false,
      error: "Gmail could not send this message. Check the Apps Script execution log and Gmail sending quota."
    });
  }
}

function jsonOutput_(value) {
  return ContentService
    .createTextOutput(JSON.stringify(value))
    .setMimeType(ContentService.MimeType.JSON);
}

function constantTimeEqual_(first, second) {
  if (first.length !== second.length) return false;
  var difference = 0;
  for (var index = 0; index < first.length; index++) {
    difference |= first.charCodeAt(index) ^ second.charCodeAt(index);
  }
  return difference === 0;
}

/**
 * Run once from the Apps Script editor after saving the project.
 * It requests the permission needed for MailApp. It does not send email.
 */
function authorizeMailService() {
  Logger.log("Remaining Gmail recipients today: " + MailApp.getRemainingDailyQuota());
}
