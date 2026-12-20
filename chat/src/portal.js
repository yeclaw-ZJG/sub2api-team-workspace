import { CHAT_BASE, employeeId, modelName } from "../workspace.js";

function keyId(value) {
  if (typeof value === "number" && !Number.isSafeInteger(value)) return "";
  if (!["string", "number", "bigint"].includes(typeof value)) return "";
  return employeeId(String(value));
}

// Read the controls at request time. A direct share visit has no portal parent.
export function selection() {
  try {
    if (window.parent !== window && window.parent.location.origin === window.location.origin) {
      const current = window.parent.teamToolSelection?.();
      return {
        text: keyId(current?.text),
        image: keyId(current?.image),
        model: modelName(current?.model),
      };
    }
  } catch {
    // The parent may be navigating away. The portal resolves an empty selection.
  }
  return { text: "", image: "", model: "" };
}

export function listenForModel(onChange) {
  function receive(event) {
    if (window.parent === window || event.source !== window.parent || event.origin !== window.location.origin) return;
    if (event.data?.type !== "team-model") return;
    const value = modelName(event.data.model);
    if (value || event.data.model === "") onChange(value);
  }
  window.addEventListener("message", receive);
  return () => window.removeEventListener("message", receive);
}

export function apiClient(ownerId = "", invalidate = () => {}) {
  return async function api(path, options = {}) {
    const url = new URL(CHAT_BASE + "api/" + path, window.location.origin);
    if (url.origin !== window.location.origin || !url.pathname.startsWith(CHAT_BASE + "api/")) {
      throw new Error("请求地址无效");
    }
    const { text, image, model } = selection();
    const headers = new Headers(options.headers);
    if (text) headers.set("X-Team-Text-ID", text);
    if (image) headers.set("X-Team-Image-ID", image);
    if (model) headers.set("X-Team-Selected-Model", model);
    if (ownerId) headers.set("X-Chat-Owner", ownerId);
    const response = await fetch(url, {
      ...options, headers, mode: "same-origin", credentials: "same-origin", redirect: "error", cache: "no-store",
    });
    if (response.status === 401 || (response.status === 409 && (await response.clone().json().catch(() => ({}))).accountChanged)) {
      invalidate();
    }
    return response;
  };
}

export function themeKey(userId) {
  return "pc:chat:" + userId + ":theme";
}
