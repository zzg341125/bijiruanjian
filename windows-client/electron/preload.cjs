const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("quyang", {
  loadData: () => ipcRenderer.invoke("data:load"),
  saveData: (data) => ipcRenderer.invoke("data:save", data),
  chooseImages: () => ipcRenderer.invoke("attachments:choose"),
  chooseImport: () => ipcRenderer.invoke("data:choose-import"),
  exportData: (data) => ipcRenderer.invoke("data:export", data),
  exportHtml: (payload) => ipcRenderer.invoke("note:export-html", payload),
  testWebDav: (config) => ipcRenderer.invoke("webdav:test", config),
  syncWebDav: (config, notes, states, index) =>
    ipcRenderer.invoke("webdav:sync", config, notes, states, index),
  downloadWebDav: (config) => ipcRenderer.invoke("webdav:download", config),
  getAppVersion: () => ipcRenderer.invoke("updater:version"),
  checkForUpdates: () => ipcRenderer.invoke("updater:check"),
  installUpdate: () => ipcRenderer.invoke("updater:install"),
  onUpdaterStatus: (callback) => {
    const listener = (_event, status) => callback(status);
    ipcRenderer.on("updater:status", listener);
    return () => ipcRenderer.removeListener("updater:status", listener);
  },
  onMenuAction: (callback) => {
    const listener = (_event, action) => callback(action);
    ipcRenderer.on("menu-action", listener);
    return () => ipcRenderer.removeListener("menu-action", listener);
  }
});
