export const MAX_VOICE_DURATION_MS = 60_000;

const RECORDING_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/mp4",
  "audio/ogg;codecs=opus",
  "audio/webm",
];

export function pickRecordingMimeType(Recorder = globalThis.MediaRecorder) {
  if (!Recorder?.isTypeSupported) return "";
  return RECORDING_MIME_TYPES.find((type) => Recorder.isTypeSupported(type)) || "";
}

export function appendTranscript(current, transcript) {
  const base = String(current || "");
  const addition = String(transcript || "").trim();
  if (!addition) return base;
  if (!base) return addition;
  if (/\s$/.test(base)) return `${base}${addition}`;
  const last = base.at(-1) || "";
  const first = addition[0] || "";
  const touchesCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(last)
    || /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(first);
  return `${base}${touchesCjk ? "" : " "}${addition}`;
}

export function microphoneErrorMessage(error, permissionState = "unknown") {
  switch (error?.name) {
    case "NotAllowedError":
    case "SecurityError":
      if (permissionState === "granted") return "浏览器已允许本站使用麦克风，但系统或其他应用阻止了采集。请关闭占用麦克风的应用后重试";
      return "无法使用麦克风。请在浏览器的网站权限中允许麦克风，然后重试";
    case "NotFoundError":
      return "没有检测到可用的麦克风";
    case "NotReadableError":
    case "AbortError":
      return "麦克风正被其他应用占用，或被系统隐私设置阻止";
    case "OverconstrainedError":
      return "当前麦克风不支持所需的录音设置";
    default:
      return "麦克风无法启动，请检查设备和系统权限后重试";
  }
}

export async function queryMicrophonePermission() {
  try {
    return (await navigator.permissions?.query({ name: "microphone" }))?.state || "unknown";
  } catch {
    return "unknown";
  }
}

export function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("无法读取录音"));
    reader.readAsDataURL(blob);
  });
}
