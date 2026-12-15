/**
 * Save each exam's Markdown record to a fixed folder in the learner's Google Drive.
 *
 * Signs in with Google Identity Services (token model) and the drive.file scope,
 * so the app can only see the folder and files it created itself.
 */

const DRIVE_FOLDER_NAME = "IELTS 口說紀錄";
const DRIVE_STORAGE = "ielts-examiner.drive"; // { clientId, folderId }
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.file";
const DRIVE_API = "https://www.googleapis.com/drive/v3";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const GIS_SRC = "https://accounts.google.com/gsi/client";

const drive = {
  token: "",
  tokenExpiresAt: 0,
  tokenClient: null,
  pending: null, // { resolve, reject } of the token request in flight
  gisLoading: null,
};

function loadDriveSettings() {
  try {
    return JSON.parse(localStorage.getItem(DRIVE_STORAGE)) || {};
  } catch {
    return {};
  }
}

function saveDriveSettings(settings) {
  try {
    if (settings) localStorage.setItem(DRIVE_STORAGE, JSON.stringify(settings));
    else localStorage.removeItem(DRIVE_STORAGE);
    return true;
  } catch {
    return false;
  }
}

function driveLinked() {
  return Boolean(loadDriveSettings().clientId);
}

function driveHasToken() {
  return Boolean(drive.token) && Date.now() < drive.tokenExpiresAt - 60_000;
}

function loadGis() {
  if (window.google?.accounts?.oauth2) return Promise.resolve();
  if (!drive.gisLoading) {
    drive.gisLoading = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = GIS_SRC;
      script.async = true;
      script.onload = () => resolve();
      script.onerror = () => {
        drive.gisLoading = null;
        reject(new Error("無法載入 Google 登入元件，請確認網路。"));
      };
      document.head.appendChild(script);
    });
  }
  return drive.gisLoading;
}

function initTokenClient(clientId) {
  drive.tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: clientId,
    scope: DRIVE_SCOPE,
    callback: (response) => {
      const pending = drive.pending;
      drive.pending = null;
      if (!pending) return;
      if (response.error || !response.access_token) {
        pending.reject(new Error(response.error_description || response.error || "Google 沒有授權"));
        return;
      }
      drive.token = response.access_token;
      drive.tokenExpiresAt = Date.now() + Number(response.expires_in || 3600) * 1000;
      pending.resolve(drive.token);
    },
    error_callback: (error) => {
      const pending = drive.pending;
      drive.pending = null;
      if (!pending) return;
      const closed = error?.type === "popup_closed";
      const blocked = error?.type === "popup_failed_to_open";
      pending.reject(
        new Error(blocked ? "Google 登入視窗被瀏覽器擋住了" : closed ? "Google 登入視窗被關掉了" : "Google 登入失敗")
      );
    },
  });
}

// Load Google's sign-in script early so a later click can open its popup right away
async function prepareDrive() {
  const { clientId } = loadDriveSettings();
  if (!clientId) return;
  await loadGis();
  if (!drive.tokenClient) initTokenClient(clientId);
}

/**
 * Ask Google for an access token. Call it straight from a click handler:
 * browsers block the sign-in popup otherwise. consent forces the account chooser.
 */
function requestDriveToken({ consent = false } = {}) {
  if (driveHasToken() && !consent) return Promise.resolve(drive.token);
  if (!drive.tokenClient) return Promise.reject(new Error("Google 登入元件還沒載入，請再按一次。"));
  if (drive.pending) drive.pending.reject(new Error("已重新要求授權"));
  return new Promise((resolve, reject) => {
    drive.pending = { resolve, reject };
    drive.tokenClient.requestAccessToken({ prompt: consent ? "consent" : "" });
  });
}

async function driveFetch(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { Authorization: `Bearer ${drive.token}`, ...(options.headers || {}) },
  });
  if (response.status === 401) {
    drive.token = "";
    const error = new Error("Google 授權過期，請重新連結");
    error.needsAuth = true;
    throw error;
  }
  if (!response.ok) {
    let detail = "";
    try {
      detail = (await response.json()).error?.message || "";
    } catch {}
    throw new Error(`Google 雲端硬碟回應 ${response.status}${detail ? `：${detail}` : ""}`);
  }
  return response.json();
}

// The fixed folder: the stored one if it still exists, else the app's own by name, else a new one
async function ensureDriveFolder() {
  const settings = loadDriveSettings();
  if (settings.folderId) {
    try {
      const folder = await driveFetch(`${DRIVE_API}/files/${encodeURIComponent(settings.folderId)}?fields=id,trashed`);
      if (!folder.trashed) return folder.id;
    } catch (error) {
      if (error.needsAuth) throw error;
    }
  }

  const name = DRIVE_FOLDER_NAME.replace(/'/g, "\\'");
  const q = `name='${name}' and mimeType='application/vnd.google-apps.folder' and trashed=false`;
  const found = await driveFetch(`${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id)&spaces=drive`);
  let folderId = found.files?.[0]?.id;
  if (!folderId) {
    const created = await driveFetch(`${DRIVE_API}/files?fields=id`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: DRIVE_FOLDER_NAME, mimeType: "application/vnd.google-apps.folder" }),
    });
    folderId = created.id;
  }
  saveDriveSettings({ ...loadDriveSettings(), folderId });
  return folderId;
}

/**
 * Create the file in the folder, or overwrite fileId if given.
 * Returns the file id. Needs a token (requestDriveToken) first.
 */
async function uploadDriveMarkdown(name, content, fileId) {
  if (!driveHasToken()) {
    const error = new Error("需要重新連結 Google 雲端硬碟");
    error.needsAuth = true;
    throw error;
  }
  const type = "text/markdown;charset=utf-8";
  if (fileId) {
    try {
      const updated = await driveFetch(`${DRIVE_UPLOAD}/files/${encodeURIComponent(fileId)}?uploadType=media&fields=id`, {
        method: "PATCH",
        headers: { "Content-Type": type },
        body: content,
      });
      return updated.id;
    } catch (error) {
      if (error.needsAuth) throw error;
      // The file was deleted meanwhile: make a new one below
    }
  }

  const folderId = await ensureDriveFolder();
  const boundary = `ielts-${Math.random().toString(36).slice(2)}`;
  const metadata = { name, mimeType: "text/markdown", parents: [folderId] };
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\nContent-Type: ${type}\r\n\r\n${content}\r\n--${boundary}--`;
  const created = await driveFetch(`${DRIVE_UPLOAD}/files?uploadType=multipart&fields=id`, {
    method: "POST",
    headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
    body,
  });
  return created.id;
}

// Upload a file the learner picked, unless the folder already has one with that name
async function importDriveMarkdown(name, content) {
  if (!driveHasToken()) {
    const error = new Error("需要重新連結 Google 雲端硬碟");
    error.needsAuth = true;
    throw error;
  }
  const folderId = await ensureDriveFolder();
  const q = `'${folderId}' in parents and name='${name.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}' and trashed=false`;
  const found = await driveFetch(`${DRIVE_API}/files?q=${encodeURIComponent(q)}&fields=files(id)&spaces=drive`);
  if (found.files?.length) return false;
  await uploadDriveMarkdown(name, content, null);
  return true;
}

function unlinkDrive() {
  if (drive.token && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(drive.token, () => {});
  Object.assign(drive, { token: "", tokenExpiresAt: 0, tokenClient: null });
  saveDriveSettings(null);
}
