// v2.7: shared model / send-settings source of truth, used by BOTH
// the Composer (per-turn send) and the New Session modal (initial
// spawn). Previously these lived inside Composer.tsx, so a session
// started by typing a prompt directly in the New Session modal
// couldn't pick a model — it always spawned with the server default.
// Extracting them here lets the modal reuse the same model list AND
// the same persisted defaults the Composer writes to localStorage.
//
// 中: Composer 和"新建 session" modal 共用的模型/发送设置来源。
// 之前这些定义在 Composer 里,导致在新建 modal 里直接填 prompt 创建
// 的 session 没法选模型(只能用服务端默认)。提取到这里后,modal
// 复用同一份模型列表 + Composer 写进 localStorage 的持久默认值。

// Model list mirrors what Claude Code's `--model` flag accepts,
// newest-first. Kept current with Anthropic's published lineup.
// 中: 与官方最新型号同步,新的在前。
export const MODELS = [
  { id: "claude-opus-4-8", label: "Opus 4.8" },
  { id: "claude-sonnet-4-6", label: "Sonnet 4.6" },
  { id: "claude-haiku-4-5", label: "Haiku 4.5" },
  { id: "claude-fable-5", label: "Fable 5" },
] as const;

export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

export interface ComposerSettings {
  model: string;
  effort: Effort;
  fastMode: boolean;
}

export const DEFAULT_SETTINGS: ComposerSettings = {
  model: "claude-opus-4-8",
  effort: "medium",
  fastMode: false,
};

export const SETTINGS_KEY = "loomscope:composer:settings";

/** Read the persisted composer settings, validating each field so a
 *  stale / hand-edited localStorage value can't inject a bad model or
 *  effort. Falls back to DEFAULT_SETTINGS on any problem.
 *  中: 读持久化设置,逐字段校验,坏值回退默认。 */
export function loadSettings(): ComposerSettings {
  try {
    const v = window.localStorage.getItem(SETTINGS_KEY);
    if (!v) return DEFAULT_SETTINGS;
    const parsed = JSON.parse(v) as Partial<ComposerSettings>;
    return {
      model:
        typeof parsed.model === "string" &&
        MODELS.some((m) => m.id === parsed.model)
          ? parsed.model
          : DEFAULT_SETTINGS.model,
      effort: (EFFORT_LEVELS as readonly string[]).includes(
        parsed.effort as string,
      )
        ? (parsed.effort as Effort)
        : DEFAULT_SETTINGS.effort,
      fastMode:
        typeof parsed.fastMode === "boolean"
          ? parsed.fastMode
          : DEFAULT_SETTINGS.fastMode,
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}
