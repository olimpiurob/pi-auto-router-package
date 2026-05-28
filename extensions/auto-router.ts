import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
type ProfileName = "low" | "medium" | "high";
type Mode = "enforce" | "notify-only";
type Strategy = "rules" | "llm" | "hybrid";

type Profile = { model?: string; thinking?: ThinkingLevel };
type RuleConfig = string | { match: string; regex?: boolean; reason?: string };

type Config = {
  enabled?: boolean;
  notify?: boolean;
  mode?: Mode;
  strategy?: Strategy;
  confirmHigh?: boolean;
  classifier?: {
    enabled?: boolean;
    model?: string;
    thinking?: ThinkingLevel;
    confidenceThreshold?: number;
    includeRecentMessages?: number;
    timeoutMs?: number;
  };
  defaultProfile?: ProfileName;
  profiles?: Partial<Record<ProfileName, Profile>>;
  rules?: Partial<Record<"medium" | "high", RuleConfig[]>>;
};

type Route = {
  profile: ProfileName;
  cleanedPrompt: string;
  forced: boolean;
  reason: string;
};

const DEFAULT_CONFIG: Required<Pick<Config, "enabled" | "notify" | "defaultProfile" | "mode" | "strategy" | "confirmHigh">> & Config = {
  enabled: true,
  notify: true,
  mode: "enforce",
  strategy: "hybrid",
  confirmHigh: false,
  classifier: {
    enabled: true,
    model: "openai-codex/gpt-5.5",
    thinking: "minimal",
    confidenceThreshold: 0.65,
    includeRecentMessages: 6,
    timeoutMs: 20000,
  },
  defaultProfile: "low",
  profiles: {
    low: { model: "openai-codex/gpt-5.5", thinking: "low" },
    medium: { model: "openai-codex/gpt-5.5", thinking: "medium" },
    high: { model: "openai-codex/gpt-5.5", thinking: "high" },
  },
  rules: {
    high: [
      "architecture", "design", "migration", "migrate", "security", "threat model",
      "production", "root cause", "root-cause", "race condition", "deadlock",
      "data loss", "corruption", "complex refactor", "large refactor", "plan",
      "strategy", "deeply", "think hard",
      { match: "\\b(drop|truncate|delete)\\b.*\\b(production|prod|database|db)\\b", regex: true, reason: "dangerous data operation" },
    ],
    medium: [
      "debug", "bug", "failing test", "tests fail", "fix tests", "docker", "compose",
      "container", "refactor", "multi-file", "multiple files", "implement", "feature",
      "investigate", "trace", "regression",
    ],
  },
};

function configPath() {
  return join(process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME ?? "", ".pi", "agent"), "auto-router.json");
}

function loadConfig(): Config {
  const path = configPath();
  if (!existsSync(path)) return DEFAULT_CONFIG;
  try {
    const userConfig = JSON.parse(readFileSync(path, "utf8"));
    return {
      ...DEFAULT_CONFIG,
      ...userConfig,
      profiles: { ...DEFAULT_CONFIG.profiles, ...(userConfig.profiles ?? {}) },
      rules: { ...DEFAULT_CONFIG.rules, ...(userConfig.rules ?? {}) },
      classifier: { ...DEFAULT_CONFIG.classifier, ...(userConfig.classifier ?? {}) },
    };
  } catch {
    return DEFAULT_CONFIG;
  }
}

function parseModelSpec(spec: string): { provider?: string; model: string } {
  const slash = spec.indexOf("/");
  if (slash === -1) return { model: spec };
  return { provider: spec.slice(0, slash), model: spec.slice(slash + 1) };
}

function matchesRule(promptLower: string, rule: RuleConfig): string | undefined {
  if (typeof rule === "string") {
    return promptLower.includes(rule.toLowerCase()) ? rule : undefined;
  }
  if (rule.regex) {
    try {
      return new RegExp(rule.match, "i").test(promptLower) ? (rule.reason ?? rule.match) : undefined;
    } catch {
      return undefined;
    }
  }
  return promptLower.includes(rule.match.toLowerCase()) ? (rule.reason ?? rule.match) : undefined;
}

function classify(prompt: string, config: Config): Route {
  const trimmed = prompt.trim();
  const forced = trimmed.match(/^(low|medium|high)\s*:\s*/i);
  if (forced) {
    const profile = forced[1].toLowerCase() as ProfileName;
    return { profile, cleanedPrompt: trimmed.slice(forced[0].length), forced: true, reason: "manual prefix" };
  }

  const text = trimmed.toLowerCase();
  for (const rule of config.rules?.high ?? []) {
    const reason = matchesRule(text, rule);
    if (reason) return { profile: "high", cleanedPrompt: prompt, forced: false, reason: `matched high rule: ${reason}` };
  }
  for (const rule of config.rules?.medium ?? []) {
    const reason = matchesRule(text, rule);
    if (reason) return { profile: "medium", cleanedPrompt: prompt, forced: false, reason: `matched medium rule: ${reason}` };
  }
  return { profile: config.defaultProfile ?? "low", cleanedPrompt: prompt, forced: false, reason: "default profile" };
}


const execFileAsync = promisify(execFile);

function recentContext(ctx: any, count: number): string {
  try {
    const branch = ctx.sessionManager.getBranch?.() ?? [];
    return branch
      .slice(-count)
      .map((entry: any) => {
        const role = entry.role ?? entry.type ?? entry.customType ?? "entry";
        const content = typeof entry.content === "string" ? entry.content : JSON.stringify(entry.content ?? entry).slice(0, 800);
        return `${role}: ${content}`;
      })
      .join("\n---\n")
      .slice(-6000);
  } catch {
    return "";
  }
}

function parseClassifierJson(output: string): { profile?: ProfileName; confidence?: number; reason?: string } | undefined {
  const match = output.match(/\{[\s\S]*\}/);
  if (!match) return undefined;
  try {
    const parsed = JSON.parse(match[0]);
    if (["low", "medium", "high"].includes(parsed.profile)) return parsed;
  } catch {}
  return undefined;
}

async function classifyWithPi(prompt: string, config: Config, ctx: any): Promise<Route | undefined> {
  const classifier = config.classifier ?? {};
  if (classifier.enabled === false) return undefined;

  const modelArgs = classifier.model ? ["--model", classifier.model] : [];
  const thinkingArgs = classifier.thinking ? ["--thinking", classifier.thinking] : [];
  const context = recentContext(ctx, classifier.includeRecentMessages ?? 6);
  const system = `Classify the user's coding-agent task into exactly one routing profile.\n\nProfiles:\n- low: simple Q&A, summaries, docs, tiny edits, formatting, straightforward commands.\n- medium: debugging, failing tests, Docker/container issues, normal implementation, multi-file edits, moderate refactors.\n- high: architecture/design, migrations, security, production-risk, data-loss risk, complex root-cause analysis, large/risky refactors.\n\nReturn only JSON: {"profile":"low|medium|high","confidence":0.0-1.0,"reason":"short reason"}.\nPrefer lower profile when uncertain.`;
  const classifierPrompt = `${system}\n\nRecent session context:\n${context || "(none)"}\n\nCurrent user prompt:\n${prompt}`;

  try {
    const { stdout } = await execFileAsync("pi", [
      "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-session",
      ...modelArgs, ...thinkingArgs,
      "-p", classifierPrompt,
    ], {
      timeout: classifier.timeoutMs ?? 20000,
      cwd: ctx.cwd,
      env: { ...process.env, PI_SKIP_VERSION_CHECK: "1" },
      maxBuffer: 1024 * 1024,
    });
    const parsed = parseClassifierJson(stdout);
    if (!parsed?.profile) return undefined;
    const confidence = typeof parsed.confidence === "number" ? parsed.confidence : 0;
    if (confidence < (classifier.confidenceThreshold ?? 0.65)) return undefined;
    return {
      profile: parsed.profile,
      cleanedPrompt: prompt,
      forced: false,
      reason: `LLM classifier (${confidence.toFixed(2)}): ${parsed.reason ?? "no reason"}`,
    };
  } catch {
    return undefined;
  }
}

function describeProfile(config: Config, name: ProfileName) {
  const profile = config.profiles?.[name] ?? {};
  return `${name}=${profile.model ?? "current"}/${profile.thinking ?? "current"}`;
}

export default function (pi: ExtensionAPI) {
  let config = loadConfig();

  pi.registerCommand("auto-router", {
    description: "Automatic model/thinking routing: status, test <prompt>, on, off, reload, mode enforce|notify-only",
    handler: async (args, ctx) => {
      const raw = args.trim();
      const arg = raw.toLowerCase();

      if (arg === "on") {
        config.enabled = true;
        ctx.ui.notify("Auto-router enabled", "info");
        return;
      }
      if (arg === "off") {
        config.enabled = false;
        ctx.ui.notify("Auto-router disabled", "info");
        return;
      }
      if (arg === "reload") {
        config = loadConfig();
        ctx.ui.notify(`Auto-router reloaded from ${configPath()}`, "info");
        return;
      }
      if (arg === "mode enforce") {
        config.mode = "enforce";
        ctx.ui.notify("Auto-router mode: enforce", "info");
        return;
      }
      if (arg === "mode notify-only") {
        config.mode = "notify-only";
        ctx.ui.notify("Auto-router mode: notify-only", "info");
        return;
      }
      if (arg === "strategy rules" || arg === "strategy llm" || arg === "strategy hybrid") {
        config.strategy = arg.split(" ")[1] as Strategy;
        ctx.ui.notify(`Auto-router strategy: ${config.strategy}`, "info");
        return;
      }
      if (arg.startsWith("test ")) {
        const prompt = raw.slice(5);
        const route = config.strategy === "llm" ? (await classifyWithPi(prompt, config, ctx)) ?? classify(prompt, config) : classify(prompt, config);
        const profile = config.profiles?.[route.profile] ?? {};
        ctx.ui.notify(
          `Auto-router test: ${route.profile} → ${profile.model ?? "current model"}, thinking ${profile.thinking ?? "current"}. Reason: ${route.reason}`,
          "info",
        );
        return;
      }

      ctx.ui.notify(
        `Auto-router ${config.enabled === false ? "off" : "on"}. Mode: ${config.mode ?? "enforce"}. Strategy: ${config.strategy ?? "hybrid"}. ` +
          `Default: ${config.defaultProfile ?? "low"}. Confirm high: ${config.confirmHigh ? "yes" : "no"}. ` +
          `${describeProfile(config, "low")}, ${describeProfile(config, "medium")}, ${describeProfile(config, "high")}`,
        "info",
      );
    },
  });

  pi.on("input", async (event) => {
    if (event.source === "extension") return { action: "continue" };
    const forced = event.text.trim().match(/^(low|medium|high)\s*:\s*/i);
    if (forced) return { action: "transform", text: classify(event.text, config).cleanedPrompt };
    return { action: "continue" };
  });

  pi.on("before_agent_start", async (event, ctx) => {
    config = loadConfig();
    if (config.enabled === false) return;

    const ruleRoute = classify(event.prompt, config);
    let route = ruleRoute;
    if (!ruleRoute.forced && config.strategy !== "rules") {
      const shouldAskClassifier = config.strategy === "llm" || (config.strategy === "hybrid" && ruleRoute.reason === "default profile");
      if (shouldAskClassifier) route = (await classifyWithPi(event.prompt, config, ctx)) ?? ruleRoute;
    }
    const profile = config.profiles?.[route.profile];
    if (!profile) return;

    if (config.confirmHigh && route.profile === "high" && !route.forced) {
      const ok = await ctx.ui.confirm("Auto-router", `Route this task as HIGH?\nReason: ${route.reason}`);
      if (!ok) return;
    }

    if (config.mode === "notify-only") {
      if (config.notify !== false) {
        ctx.ui.notify(
          `Auto-router notify-only: would route ${route.profile} → ${profile.model ?? "current model"}, thinking ${profile.thinking ?? "current"}. Reason: ${route.reason}`,
          "info",
        );
      }
      return;
    }

    let modelOk = true;
    if (profile.model) {
      const spec = parseModelSpec(profile.model);
      const model = spec.provider
        ? ctx.modelRegistry.find(spec.provider, spec.model)
        : ctx.modelRegistry.getAll().find((m) => m.id === spec.model || `${m.provider}/${m.id}` === spec.model);
      modelOk = model ? await pi.setModel(model) : false;
    }

    if (profile.thinking) pi.setThinkingLevel(profile.thinking);

    if (config.notify !== false) {
      const suffix = modelOk ? "" : " (model unavailable; kept current model)";
      ctx.ui.notify(
        `Auto-router: ${route.profile}${route.forced ? " (manual)" : ""} → ${profile.model ?? "current model"}, thinking ${profile.thinking ?? pi.getThinkingLevel()}. Reason: ${route.reason}${suffix}`,
        modelOk ? "info" : "warning",
      );
    }
  });
}
