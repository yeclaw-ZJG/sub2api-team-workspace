// Shared by the server, the Vite build and the browser. The portal strips this prefix.
export const CHAT_BASE = "/workspace/embed/chat/";

export function modelName(value) {
  return typeof value === "string" && /^[a-zA-Z0-9._:@+/\[\]-]{1,256}$/.test(value) ? value : "";
}

// Keep the canonical decimal string intact even if the database uses a 64-bit ID.
export function employeeId(value) {
  return typeof value === "string" && /^[1-9]\d{0,18}$/.test(value) ? value : "";
}
