const clientId = "22453315336-srtiodufp9tdksr3bo9niuskh5pgov0v.apps.googleusercontent.com";
const scope = "https://www.googleapis.com/auth/gmail.readonly";
const gmailAlphabet = "BCDFGHJKLMNPQRSTVWXZbcdfghjklmnpqrstvwxz";
const base64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
let authorization;
let accessToken;
let expiresAt = 0;
let connectionVersion = 0;

export function resetGmailConnection() {
  connectionVersion++;
  accessToken = undefined;
}

function gmailReference(address) {
  const url = new URL(address);
  const routePath = url.hash.slice(1).split("?")[0];
  const token = routePath.split("/").filter(Boolean).at(-1) || url.searchParams.get("th");
  if (/^[a-f0-9]{12,16}$/i.test(token)) return { message: token, thread: token };
  const direct = /^(msg|thread)-f:(\d{1,20})$/.exec(token || "");
  if (direct) return { [direct[1] === "msg" ? "message" : "thread"]: BigInt(direct[2]).toString(16) };
  if (!token || token.length > 160 || !Array.from(token).every((char) => gmailAlphabet.includes(char))) return {};

  // Gmail encodes the web route in a consonant-only alphabet. A route can
  // contain a message ID even when its conversation ID cannot be converted.
  let value = 0n;
  for (const char of token) value = value * BigInt(gmailAlphabet.length) + BigInt(gmailAlphabet.indexOf(char));
  let encoded = "";
  while (value) {
    encoded = base64[Number(value % 64n)] + encoded;
    value /= 64n;
  }
  if (encoded.length % 4 === 1) return {};
  const route = atob(encoded);
  const message = /(?:^|\|)msg-f:(\d{1,20})(?:\||$)/.exec(route);
  if (message) return { message: BigInt(message[1]).toString(16) };
  const messageAlias = /(?:^|\|)(msg-a:r-?\d{1,20})(?:\||$)/.exec(route);
  if (messageAlias) return { message: messageAlias[1], alias: true };
  const thread = /^(?:thread-)?f:(\d{1,20})(?:\||$)/.exec(route);
  return thread ? { thread: BigInt(thread[1]).toString(16) } : {};
}

function gmailToken() {
  if (accessToken && Date.now() < expiresAt) return Promise.resolve(accessToken);
  if (authorization) return authorization;
  const oauth = window.google?.accounts?.oauth2;
  if (!oauth) throw new Error("Google sign-in is unavailable. Reload the page and try again.");
  const version = connectionVersion;
  authorization = new Promise((resolve, reject) => {
    const client = oauth.initTokenClient({
      client_id: clientId,
      scope,
      include_granted_scopes: false,
      callback(response) {
        if (version !== connectionVersion) {
          reject(new Error("The PM04 account changed. Try saving the PDF again."));
          return;
        }
        if (!response.access_token || !oauth.hasGrantedAllScopes(response, scope)) {
          reject(new Error("Allow Gmail read access to save a PDF."));
          return;
        }
        accessToken = response.access_token;
        expiresAt = Date.now() + (Number(response.expires_in) - 60) * 1000;
        resolve(accessToken);
      },
      error_callback() { reject(new Error("Google sign-in was interrupted. Try saving the PDF again.")); }
    });
    client.requestAccessToken({ prompt: "select_account" });
  }).finally(() => { authorization = undefined; });
  return authorization;
}

async function gmailRequest(path, token, alias = false) {
  const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/" + path, {
    headers: { Authorization: "Bearer " + token }
  });
  if (response.status === 404 || (alias && response.status === 400)) return null;
  if (response.status === 401) {
    if (accessToken === token) accessToken = undefined;
    throw new Error("Gmail access expired. Try saving the PDF again.");
  }
  if (response.status === 403) {
    const { error } = await response.json().catch(() => ({}));
    const reasons = [...(error?.errors || []), ...(error?.details || [])].map(({ reason }) => reason);
    if (reasons.includes("SERVICE_DISABLED") || reasons.includes("accessNotConfigured")) {
      throw new Error("Enable Gmail API in the Google Cloud project that owns the PM04 OAuth client, then retry.");
    }
    if (reasons.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT") || reasons.includes("insufficientPermissions")) {
      if (accessToken === token) resetGmailConnection();
      throw new Error("Google did not grant Gmail read access. Retry and allow PM04 to read email.");
    }
    if (reasons.includes("domainPolicy")) throw new Error("Your Google Workspace administrator blocks Gmail access for PM04.");
    if (reasons.some((reason) => /limitExceeded|quotaExceeded/i.test(reason || ""))) {
      throw new Error("The Gmail API reached a usage limit. Try again later.");
    }
    throw new Error(error?.message ? "Gmail denied access: " + error.message : "Gmail denied access (403).");
  }
  if (!response.ok) throw new Error("Gmail could not load the email. Try again.");
  return response.json();
}

function emailPart(part, mimeType) {
  if (part.filename) return undefined;
  if (part.mimeType === mimeType && (part.body?.data || part.body?.attachmentId)) return part;
  for (const child of part.parts || []) {
    const match = emailPart(child, mimeType);
    if (match) return match;
  }
}

async function emailText(message, token) {
  const payload = message.payload;
  const headers = new Map((payload.headers || []).map(({ name, value }) => [name.toLowerCase(), value]));
  const part = emailPart(payload, "text/plain") || emailPart(payload, "text/html");
  let body = "";
  if (part) {
    const data = part.body.data || (await gmailRequest(
      `messages/${message.id}/attachments/${encodeURIComponent(part.body.attachmentId)}`, token
    ))?.data;
    if (!data) throw new Error("Gmail could not load the full email body.");
    const bytes = Uint8Array.from(atob(data.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
    const contentType = part.headers?.find(({ name }) => name.toLowerCase() === "content-type")?.value;
    const charset = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType || "")?.[1];
    let decoder = new TextDecoder();
    if (charset) {
      try { decoder = new TextDecoder(charset); } catch { /* Gmail may return an unknown charset label. */ }
    }
    body = decoder.decode(bytes);
    if (part.mimeType === "text/html") {
      const template = document.createElement("template");
      template.innerHTML = body;
      template.content.querySelectorAll("script, style, head, template").forEach((element) => element.remove());
      template.content.querySelectorAll("br, p, div, li, tr, blockquote").forEach((element) => element.after("\n"));
      body = template.content.textContent.trim();
    }
  } else if (message.snippet) {
    throw new Error("Gmail did not provide a readable body for this email.");
  }
  return ["Subject: " + (headers.get("subject") || "(No subject)"),
    ...["from", "to", "cc", "date"].filter((name) => headers.has(name))
      .map((name) => name[0].toUpperCase() + name.slice(1) + ": " + headers.get(name)), "", body].join("\n");
}

function emailPdf(emails) {
  const pdf = new window.jspdf.jsPDF({ unit: "pt", format: "letter", compress: true });
  const canvas = document.createElement("canvas");
  const width = 612;
  const height = 792;
  const margin = 40;
  canvas.width = width * 2;
  canvas.height = height * 2;
  const context = canvas.getContext("2d");
  context.scale(2, 2);
  context.font = "11px sans-serif";
  context.textBaseline = "top";
  let pageCount = 0;
  let y;

  function clearPage() {
    context.fillStyle = "white";
    context.fillRect(0, 0, width, height);
    context.fillStyle = "black";
    y = margin;
  }

  function savePage() {
    if (pageCount++) pdf.addPage();
    pdf.addImage(canvas.toDataURL("image/jpeg", .78), "JPEG", 0, 0, width, height);
  }

  function draw(line) {
    if (y + 15 > height - margin) {
      savePage();
      clearPage();
    }
    context.fillText(line, margin, y);
    y += 15;
  }

  for (const email of emails) {
    clearPage();
    for (const paragraph of email.replace(/\r\n?/g, "\n").split("\n")) {
      let line = "";
      for (const word of paragraph.match(/\s+|\S+/gu) || []) {
        if (context.measureText(line + word).width <= width - 2 * margin) {
          line += word;
          continue;
        }
        if (line) draw(line);
        line = "";
        for (const char of word.trimStart()) {
          if (context.measureText(line + char).width > width - 2 * margin) {
            draw(line);
            line = "";
          }
          line += char;
        }
      }
      draw(line);
    }
    savePage();
  }
  return pdf.output("datauristring").split(",")[1];
}

export function isGmailUrl(address) {
  if (!address) return false;
  const url = new URL(address);
  return url.origin === "https://mail.google.com" && url.pathname.startsWith("/mail/") &&
    Boolean(url.hash || url.searchParams.has("th"));
}

export function canCaptureGmailUrl(address) {
  const { message, thread } = gmailReference(address);
  return Boolean(message || thread);
}

export async function searchGmailMessages(query) {
  const token = await gmailToken();
  const params = new URLSearchParams({ q: query, maxResults: "10" });
  const result = await gmailRequest("messages?" + params, token);
  const metadata = "?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date";
  const emails = await Promise.all((result?.messages || []).map(({ id }) =>
    gmailRequest(`messages/${encodeURIComponent(id)}${metadata}`, token)));
  const messages = emails.filter(Boolean).map(({ id, payload }) => {
    const headers = new Map((payload.headers || []).map(({ name, value }) => [name.toLowerCase(), value]));
    return { id, subject: headers.get("subject") || "(No subject)", from: headers.get("from"), date: headers.get("date") };
  });
  return { messages, hasMore: Boolean(result?.nextPageToken) };
}

export async function captureGmailPdf(address, chosenMessage, { dateOnly } = {}) {
  const { message, thread, alias } = chosenMessage ? { message: chosenMessage } : gmailReference(address);
  if (!message && !thread) throw new Error("Search Gmail to choose the email for this link.");
  if (!dateOnly && !window.jspdf) throw new Error("PDF tools are unavailable. Reload the page and try again.");
  const token = await gmailToken();
  const format = dateOnly ? "metadata&metadataHeaders=Date" : "full";
  const email = message && await gmailRequest(`messages/${encodeURIComponent(message)}?format=${format}`, token, alias);
  const emails = email ? [email] : thread ? (await gmailRequest(`threads/${thread}?format=${format}`, token))?.messages : [];
  if (!emails?.length) {
    if (alias) return null;
    if (accessToken === token) resetGmailConnection();
    throw new Error("Gmail could not find this email. Try again with the Gmail account that can open it.");
  }
  const dateHeader = emails[0].payload.headers?.find(({ name }) => name.toLowerCase() === "date");
  const timestamp = Date.parse(dateHeader?.value);
  const sentAt = Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
  const data = dateOnly ? null : emailPdf(await Promise.all(emails.map((item) => emailText(item, token))));
  return { sentAt, data };
}
