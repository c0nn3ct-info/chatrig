import type { QwenCompletionFile } from "./protocol.js";

export const WEB_MODES = {
  chat: { label: "Chat", chatType: "t2t", subType: "t2t" },
  search: { label: "Web Search", chatType: "search", subType: "search" },
  deep_research: { label: "Deep Research", chatType: "deep_research", subType: "deep_research" },
  deep_research_webdev: { label: "Deep Research + Web Dev", chatType: "deep_research", subType: "deep_research_webdev" },
  web_dev: { label: "Web Dev", chatType: "artifacts", subType: "web_dev" },
  artifacts: { label: "Artifacts", chatType: "artifacts", subType: "artifacts" },
  slides: { label: "Slides", chatType: "slides", subType: "slides" },
  learn: { label: "Learn", chatType: "learn", subType: "learn" },
  travel: { label: "Travel Planner", chatType: "travel", subType: "travel" },
  agent_mode: { label: "Qwen Web Agent", chatType: "agent_mode", subType: "agent_mode" },
  podcast: { label: "Podcast", chatType: "deep_research", subType: "aipodcast", async: true },
  image: { label: "Image Generation", chatType: "t2i", subType: "t2i" },
  image_edit: { label: "Image Edit", chatType: "image_edit", subType: "image_edit" },
  video: { label: "Video Generation", chatType: "t2v", subType: "zaodian_generate_video", async: true },
} as const;

export type WebMode = keyof typeof WEB_MODES;
export type WebChatType = (typeof WEB_MODES)[WebMode]["chatType"];
export type WebSubType = (typeof WEB_MODES)[WebMode]["subType"];

export function parseWebMode(value: string): WebMode {
  if (Object.hasOwn(WEB_MODES, value)) return value as WebMode;
  throw new Error(`Unknown Qwen Web mode '${value}'. Choose from: ${Object.keys(WEB_MODES).join(", ")}.`);
}

// Model IDs and task payloads from the Qwen Web video picker (0.3.56).
export const VIDEO_MODELS = {
  "happyhorse-1.1": "happyhorse11",
  "happyhorse-1.0": "happyhorse",
  "wan-2.7": "wan27",
  "wan3.0-video": "wan3.0-video",
  "wan3.0-video-prime": "wan3.0-video-prime",
} as const;
export type VideoModel = keyof typeof VIDEO_MODELS;
export const DEFAULT_VIDEO_MODEL: VideoModel = "happyhorse-1.1";

export function parseVideoModel(value: string): VideoModel {
  if (Object.hasOwn(VIDEO_MODELS, value)) return value as VideoModel;
  throw new Error(`Unknown Qwen Web video model '${value}'. Choose from: ${Object.keys(VIDEO_MODELS).join(", ")}.`);
}

export function buildVideoMetadata({
  model = DEFAULT_VIDEO_MODEL,
  ratio = "16:9",
  duration = 5,
  files,
}: {
  model?: VideoModel;
  ratio?: string;
  duration?: number;
  files: QwenCompletionFile[];
}) {
  const images = files.filter((file) => file.type === "image");
  const isWan3 = model === "wan3.0-video" || model === "wan3.0-video-prime";
  const withReference = images.length > 0;
  const panelMode = isWan3 ? "omni_reference" : withReference
    ? (model === "wan-2.7" ? "first_last_frame" : "multi-reference")
    : "standard";
  const params = { resolution: "720P", duration, audio: true };
  const rootModel = VIDEO_MODELS[model];
  const req = isWan3
    ? {
        rootModel, genMode: "vid_gen", panelMode, scene: withReference ? "r2v" : "t2v",
        params: { ...params, ratio },
        media: images.map(({ url }) => ({ type: "reference_image", url })),
      }
    : {
        rootModel,
        genMode: panelMode === "multi-reference" ? "multi_ref" : "vid_gen",
        params: {
          ...params, size: ratio,
          ...(withReference && { attachments: images.map(({ id }) => ({ type: "image", materialId: id })) }),
        },
      };
  if (!isWan3 && images.some((file) => !file.id)) {
    throw new Error("Upload video reference images to Qwen before submitting the video request.");
  }
  return { size: ratio, biz_data: JSON.stringify({ bizScene: "genVideo", req }), videoGenerationMode: panelMode };
}
