import { t } from "./i18n.js";

const versionCurrent = document.getElementById("version-current");
const versionUpdate = document.getElementById("version-update");
const api = window.electronAPI;
let availableVersion = "";
let checking = false;

const refreshVersionText = () => {
  if (versionCurrent?.classList.contains("checking")) {
    versionCurrent.title = t("checking.updates");
  }
  if (versionUpdate && availableVersion) {
    versionUpdate.textContent = t("version.update.action");
    versionUpdate.title = t("version.update.hint", { ver: availableVersion });
  }
};

refreshVersionText();
document.addEventListener("langchange", refreshVersionText);

if (versionCurrent && versionUpdate && api?.onUpdateAvailable && api.checkForUpdate) {
  api.onUpdateAvailable((newVersion) => {
    if (!newVersion) return;
    availableVersion = newVersion;
    refreshVersionText();
    versionCurrent.hidden = true;
    versionUpdate.hidden = false;
  });

  versionUpdate.addEventListener("click", async () => {
    if (!availableVersion || checking) return;
    checking = true;
    try {
      await api.checkForUpdate();
    } finally {
      checking = false;
    }
  });
}

(async () => {
  if (!versionCurrent) return;
  try {
    const resp = await fetch("/api/version");
    const data = await resp.json();
    const current = data.version || "0.0.0";
    versionCurrent.textContent = `v${current}`;
    versionCurrent.title = `asHub v${current}`;
  } catch {
    versionCurrent.hidden = true;
  } finally {
    versionCurrent.classList.remove("checking");
  }
})();
