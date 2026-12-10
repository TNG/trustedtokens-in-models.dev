#!/usr/bin/env bun
/**
 * Sync providers/trustedtokens/models with https://api.trustedtokens.eu/v1/models.
 *
 * The catalog API is OpenRouter-shaped: ids, names, descriptions, architecture,
 * context_length, reasoning metadata and EUR token prices. Prices are omitted
 * from the catalog on purpose: the host publishes EUR per 1M tokens, and the
 * catalog's cost tables are USD. Everything else that the API states is
 * reflected in the generated files.
 *
 * Usage:
 *   TRUSTEDTOKENS_API_KEY=... bun .github/trustedtokens/sync.ts [--root DIR] [--dry-run] [--report FILE]
 */

import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const API_URL = "https://api.trustedtokens.eu/v1/models";
const PROVIDER_ID = "trustedtokens";
const PROVIDER_DIR = `providers/${PROVIDER_ID}`;
const MODELS_DIR = `${PROVIDER_DIR}/models`;
const PROVIDER_TOML = `${PROVIDER_DIR}/provider.toml`;
const EMBEDDINGS_SDK = "@opencode/ai/providers/openai-compatible/embeddings";

// A narrower API key returns a narrower catalog, so this is only a guard against
// a broken/truncated response, not a statement about the expected catalog size.
const MIN_REMOTE_MODELS = 5;

interface ApiModel {
  id: string;
  canonical_slug?: string | null;
  hugging_face_id?: string | null;
  name?: string | null;
  description?: string | null;
  created?: number | null;
  context_length?: number | null;
  architecture?: {
    modality?: string | null;
    input_modalities?: string[] | null;
    output_modalities?: string[] | null;
  } | null;
  pricing?: {
    prompt?: string | number | null;
    completion?: string | number | null;
    input_cache_read?: string | number | null;
  } | null;
  supported_parameters?: string[] | null;
  reasoning?: {
    mandatory?: boolean | null;
    default_enabled?: boolean | null;
    supported_efforts?: string[] | null;
    default_effort?: string | null;
  } | null;
}

interface Change {
  id: string;
  relative: string;
  baseModel?: string;
  standalone?: boolean;
}

interface Summary {
  accessed: string;
  remote: number;
  added: Change[];
  removed: Change[];
  updated: Change[];
  unchanged: number;
  warnings: string[];
  providerChanged: boolean;
}

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "default"];

// Lab ids differ from the host's ids in a few predictable places.
const PREFIX_ALIASES: Record<string, string> = {
  qwen: "alibaba",
  "zai-org": "zhipuai",
  "z-ai": "zhipuai",
  "deepseek-ai": "deepseek",
  mistralai: "mistral",
  "meta-llama": "meta",
  "amazon-fmr": "amazon",
  "alibaba-nlp": "alibaba",
  "perplexity-ai": "perplexity",
};

// Host ids with no lab file of the same name.
const BASE_MODEL_ALIASES: Record<string, string> = {
  "amazon/ergo": "amazon/ergo-1.0",
  "zhipuai/glm-5.3-long-context": "zhipuai/glm-5.3",
};

// The API does not state weights, so infer from the Hugging Face id and override
// the few entries where that is wrong.
const OPEN_WEIGHTS_OVERRIDES: Record<string, boolean> = {
  "tng-internal/tngtech/olmocr-7B-faithful": true,
};

const GROUP_PREFIX = /^(?:tng|tng-internal|tng-embedding|tng-decision)\//i;
const QUANT_SUFFIX = /-(?:fp8|fp4|fp6|int4|int8|awq|gptq|gguf|bf16|fp16|fp32|nf4)$/i;
const DATE_SUFFIX = /-\d{4}$/;
const LONG_CONTEXT_SUFFIX = /-long-context$/i;

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  if (index !== -1) return process.argv[index + 1];
  const prefix = `${name}=`;
  return process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length);
}

const root = path.resolve(option("--root") ?? process.cwd());
const dryRun = process.argv.includes("--dry-run");
const reportPath = option("--report");
const apiKey = process.env.TRUSTEDTOKENS_API_KEY;

if (!apiKey) {
  throw new Error("TRUSTEDTOKENS_API_KEY is required to sync TrustedTokens");
}
const key: string = apiKey;

const accessed = new Date().toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Fetch and parse the source
// ---------------------------------------------------------------------------

async function fetchModels(): Promise<ApiModel[]> {
  const response = await fetch(API_URL, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${key}`,
    },
  });
  if (!response.ok) {
    throw new Error(`TrustedTokens models request failed: ${response.status} ${response.statusText}`);
  }
  const body = (await response.json()) as { data?: unknown };
  if (!Array.isArray(body.data)) {
    throw new Error("TrustedTokens /v1/models did not return a data array");
  }

  const models: ApiModel[] = [];
  const seen = new Set<string>();
  for (const value of body.data) {
    if (value === null || typeof value !== "object") {
      throw new Error("TrustedTokens /v1/models returned a non-object model");
    }
    const model = value as ApiModel;
    if (typeof model.id !== "string" || model.id.length === 0) {
      throw new Error("TrustedTokens /v1/models returned a model without an id");
    }
    assertSafeRelativeId(model.id);
    assertSafeRelativeId(catalogID(model.id));
    if (seen.has(model.id)) {
      throw new Error(`TrustedTokens /v1/models lists ${model.id} twice`);
    }
    seen.add(model.id);
    models.push(model);
  }

  if (models.length < MIN_REMOTE_MODELS) {
    throw new Error(
      `TrustedTokens /v1/models returned only ${models.length} models; refusing to sync (a partial response would delete the catalog)`,
    );
  }
  return models;
}

function assertSafeRelativeId(id: string) {
  if (
    id.startsWith("/") ||
    id.includes("\\") ||
    id.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error(`Unsafe model id in TrustedTokens /v1/models: ${JSON.stringify(id)}`);
  }
}

/**
 * The host groups internal, embedding and decision models behind a routing
 * prefix that is not part of the model's catalog slug. The host accepts the
 * unprefixed id, so the prefix is dropped from both the file path and the slug.
 * `tngtech/` is a lab name, not a group, and is kept.
 */
function catalogID(remoteID: string) {
  return remoteID.replace(GROUP_PREFIX, "");
}

// ---------------------------------------------------------------------------
// Local files
// ---------------------------------------------------------------------------

async function walk(dir: string): Promise<string[]> {
  const files: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(full)));
    else if (entry.isFile() && entry.name.endsWith(".toml")) files.push(full);
  }
  return files;
}

async function localModels(): Promise<Map<string, { file: string; id: string }>> {
  const models = new Map<string, { file: string; id: string }>();
  const dir = path.join(root, MODELS_DIR);
  for (const file of await walk(dir)) {
    const relative = path.relative(dir, file).split(path.sep).join("/");
    const id = relative.slice(0, -".toml".length);
    models.set(id.toLowerCase(), { file, id });
  }
  return models;
}

async function labModels(): Promise<Map<string, string>> {
  const labs = new Map<string, string>();
  const dir = path.join(root, "models");
  let providers;
  try {
    providers = await readdir(dir, { withFileTypes: true });
  } catch {
    return labs;
  }
  for (const provider of providers) {
    if (!provider.isDirectory()) continue;
    for (const file of await walk(path.join(dir, provider.name))) {
      const relative = path.relative(dir, file).split(path.sep).join("/");
      const id = relative.slice(0, -".toml".length);
      labs.set(id.toLowerCase(), id);
    }
  }
  return labs;
}

interface Lab {
  type?: string;
  limit?: { context?: number; output?: number };
  modalities?: unknown;
  capabilities?: {
    tools?: { supported?: boolean };
    reasoning?: { supported?: boolean };
  };
}

const labCache = new Map<string, Lab | undefined>();

async function readLab(id: string | undefined): Promise<Lab | undefined> {
  if (id === undefined) return undefined;
  if (labCache.has(id)) return labCache.get(id);
  let lab: Lab | undefined;
  try {
    const file = path.join(root, "models", ...id.split("/")) + ".toml";
    lab = Bun.TOML.parse(await readFile(file, "utf8")) as Lab;
  } catch {
    lab = undefined;
  }
  labCache.set(id, lab);
  return lab;
}

function resolveBaseModel(id: string, labs: Map<string, string>): string | undefined {
  const stripped = id.replace(GROUP_PREFIX, "");
  const [rawPrefix, ...restParts] = stripped.split("/");
  if (rawPrefix === undefined || restParts.length === 0) return undefined;

  const rest = restParts.join("/");
  const prefix = PREFIX_ALIASES[rawPrefix.toLowerCase()] ?? rawPrefix;
  const base = `${prefix}/${rest}`;
  const variants = new Set<string>([base]);

  // NVIDIA-Nemotron -> nemotron, Qwen4-...-FP8 -> qwen4-..., ...-2506 -> ...
  const vendor = new RegExp(`^${escapeRegExp(rawPrefix)}-`, "i");
  const vendorless = `${prefix}/${rest.replace(vendor, "")}`;
  variants.add(vendorless);

  for (const value of [base, vendorless]) {
    let strippedVariant = value;
    for (const suffix of [QUANT_SUFFIX, DATE_SUFFIX, LONG_CONTEXT_SUFFIX]) {
      strippedVariant = strippedVariant.replace(suffix, "");
      variants.add(strippedVariant);
    }
    variants.add(value.replace(QUANT_SUFFIX, "").replace(DATE_SUFFIX, "").replace(LONG_CONTEXT_SUFFIX, ""));
  }

  const alias = BASE_MODEL_ALIASES[base.toLowerCase()] ?? BASE_MODEL_ALIASES[stripped.toLowerCase()];
  if (alias !== undefined) return labs.get(alias.toLowerCase()) ?? alias;

  for (const variant of variants) {
    const match = labs.get(variant.toLowerCase());
    if (match !== undefined) return match;
  }
  return undefined;
}

function escapeRegExp(value: string) {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------------------------------------------------------------------------
// API -> v2 document
// ---------------------------------------------------------------------------

type Doc = Record<string, any>;

function kindOf(model: ApiModel, lab: Lab | undefined): "chat" | "embedding" | "decision" {
  if (lab?.type === "embedding") return "embedding";
  if (lab?.type === "decision") return "decision";
  const outputs = model.architecture?.output_modalities ?? [];
  if (outputs.some((value) => value === "embedding" || value === "embeddings")) return "embedding";
  if (outputs.includes("decision")) return "decision";
  return "chat";
}

function reasoningDoc(model: ApiModel): Doc | undefined {
  const reasoning = model.reasoning;
  if (reasoning === null || reasoning === undefined) return undefined;

  const doc: Doc = { supported: true };
  if (Array.isArray(reasoning.supported_efforts) && reasoning.supported_efforts.length > 0) {
    doc.effort = [...new Set(reasoning.supported_efforts)].sort(
      (a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b),
    );
  }
  return doc;
}

function inputModalities(model: ApiModel): string[] {
  const values = model.architecture?.input_modalities ?? ["text"];
  const allowed = new Set(["text", "image", "audio", "video"]);
  return values.filter((value) => allowed.has(value));
}

function outputModalities(model: ApiModel, kind: "chat" | "embedding" | "decision"): string[] {
  if (kind === "embedding") return ["embedding"];
  if (kind === "decision") return ["decision"];
  const values = model.architecture?.output_modalities ?? ["text"];
  return values.filter((value) => value !== "embedding" && value !== "embeddings");
}

function isoDate(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return new Date().toISOString().slice(0, 10);
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? new Date().toISOString().slice(0, 10) : date.toISOString().slice(0, 10);
}

function hasPositivePrice(value: string | number | null | undefined) {
  if (value === null || value === undefined) return false;
  const price = Number(value);
  return Number.isFinite(price) && price > 0;
}

function buildDoc(
  model: ApiModel,
  baseModel: string | undefined,
  lab: Lab | undefined,
  existing: Doc | undefined,
): Doc {
  const kind = kindOf(model, lab);
  const params = new Set(model.supported_parameters ?? []);
  const reasoning = reasoningDoc(model);

  const doc: Doc = existing === undefined
    ? { schema: 2 }
    : structuredClone(existing);
  doc.schema = 2;

  if (baseModel !== undefined) {
    if (doc.base_model === undefined) doc.base_model = baseModel;
  } else if (existing === undefined) {
    doc.type = kind;
    doc.name = model.name ?? model.id;
    doc.description = model.description ?? `${model.name ?? model.id} served by TrustedTokens.`;
    doc.open_weights = OPEN_WEIGHTS_OVERRIDES[model.id]
      ?? (model.hugging_face_id !== null && model.hugging_face_id !== undefined);
    doc.release_date = isoDate(model.created);
    doc.modalities = {
      input: inputModalities(model),
      output: outputModalities(model, kind),
    };
  }

  const isNew = existing === undefined;
  const capabilities: Doc = { ...(doc.capabilities ?? {}) };

  // Existing files carry hand-probed reasoning controls that the catalog API does
  // not fully describe (notably `none` as an off state and the absence of a
  // toggle), so only fill in reasoning where a file has none.
  if (reasoning !== undefined) {
    if (!isNew) {
      capabilities.reasoning ??= reasoning;
    } else {
      capabilities.reasoning = reasoning;
    }
  } else if (isNew && baseModel === undefined) {
    capabilities.reasoning = { supported: false };
  }

  if (isNew) {
    if (params.has("tools")) {
      if (baseModel === undefined || lab?.capabilities?.tools?.supported !== true) {
        capabilities.tools = { ...(capabilities.tools ?? {}), supported: true };
      }
    } else if (baseModel === undefined) {
      capabilities.tools = { supported: false };
    }
  }

  if (hasPositivePrice(model.pricing?.input_cache_read)) {
    capabilities.cache = {
      ...(capabilities.cache ?? {}),
      implicit: capabilities.cache?.implicit ?? true,
    };
  }

  if (isNew && params.has("response_format")) capabilities.structured_output = true;
  if (Object.keys(capabilities).length > 0) doc.capabilities = capabilities;
  else delete doc.capabilities;

  const context = Number(model.context_length);
  if (Number.isFinite(context) && context > 0) {
    const labContext = Number(lab?.limit?.context);
    const hasOwnContext = doc.limit?.context !== undefined;
    if (baseModel === undefined) {
      // A standalone file needs a v1 output limit; the served context is the only
      // upper bound the catalog API states.
      doc.limit = { ...(doc.limit ?? {}), context, output: kind === "decision" ? 0 : context };
    } else if (hasOwnContext || !Number.isFinite(labContext) || labContext !== context) {
      doc.limit = { ...(doc.limit ?? {}), context };
      const labOutput = Number(lab?.limit?.output);
      if (Number.isFinite(labOutput) && labOutput > context) doc.limit.output = context;
    }
  }

  if (kind === "embedding") {
    doc.api ??= {};
    doc.api.embeddings ??= { sdk: { opencodeai: EMBEDDINGS_SDK } };
  }

  if (kind === "chat" && reasoning?.supported === true) {
    doc.api ??= {};
    const chat = doc.api["chat-completions"] ?? {};
    doc.api["chat-completions"] = {
      ...chat,
      compatibility: {
        ...(chat.compatibility ?? {}),
        reasoning_field: chat.compatibility?.reasoning_field ?? "reasoning_content",
      },
    };
  }

  return doc;
}

// ---------------------------------------------------------------------------
// Reading and writing a TOML file while keeping its header comments
// ---------------------------------------------------------------------------

function splitHeader(text: string) {
  const lines = text.split("\n");
  let index = 0;
  while (index < lines.length) {
    const line = lines[index].trim();
    if (line === "" || line.startsWith("#")) index++;
    else break;
  }
  const header = lines.slice(0, index).join("\n").replace(/\s+$/, "");
  const body = lines.slice(index).join("\n");
  return { header, body };
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function headerFor(model: ApiModel, kind: "chat" | "embedding" | "decision", baseModel: string | undefined) {
  const lines = [`# Catalog: ${API_URL} (accessed ${accessed}).`];
  if (baseModel === undefined) lines.push("# Generated from the catalog API; no lab model matches this id.");
  if (kind === "embedding") {
    lines.push("# Embeddings: POST https://api.trustedtokens.eu/v1/embeddings (OpenAI-compatible).");
  }
  if (model.id === "auto") {
    lines.push("# Router: `auto` picks an available model per request; it is not a single model.");
  }
  lines.push("# Pricing: the host publishes EUR per 1M tokens; omitted here rather than converted to USD.");
  const reasoning = model.reasoning;
  if (reasoning?.supported_efforts?.length) {
    const defaultEffort = reasoning.default_effort ? `, default ${reasoning.default_effort}` : "";
    lines.push(`# Reasoning: reasoning_effort = ${reasoning.supported_efforts.join("|")}${defaultEffort} (from GET /v1/models).`);
  } else if (reasoning?.mandatory === true) {
    lines.push("# Reasoning: always on (from GET /v1/models).");
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const models = await fetchModels();
const labs = await labModels();
const locals = await localModels();
const remote = new Map<string, ApiModel>();
for (const model of models) {
  const id = catalogID(model.id).toLowerCase();
  const existing = remote.get(id);
  if (existing !== undefined && existing.id !== model.id) {
    throw new Error(
      `TrustedTokens ids ${existing.id} and ${model.id} both map to catalog id ${catalogID(model.id)}`,
    );
  }
  remote.set(id, model);
}

const summary: Summary = {
  accessed,
  remote: models.length,
  added: [],
  removed: [],
  updated: [],
  unchanged: 0,
  warnings: [],
  providerChanged: false,
};

const removals = [...locals.values()].filter((local) => !remote.has(local.id.toLowerCase()));
// A key with narrower visibility must not silently delete the extra models.
if (removals.length > Math.max(2, Math.floor(locals.size / 3))) {
  throw new Error(
    `TrustedTokens /v1/models would delete ${removals.length} of ${locals.size} local models; refusing to sync (a partial response would wipe the catalog)`,
  );
}

const core = await import(pathToFileURL(path.join(root, "packages/core/src/model-file-v2.ts")).href);
const formatModelV2 = core.formatModelV2 as (doc: Doc) => string;
if (typeof formatModelV2 !== "function") {
  throw new Error("Could not load formatModelV2 from packages/core/src/model-file-v2.ts");
}

for (const model of models) {
  const id = catalogID(model.id);
  const local = locals.get(id.toLowerCase());
  const relative = `${id}.toml`;
  const file = path.join(root, MODELS_DIR, ...relative.split("/"));
  const existingText = local === undefined ? undefined : await readFile(local.file, "utf8");
  const split = existingText === undefined ? undefined : splitHeader(existingText);
  const existing = split === undefined ? undefined : (Bun.TOML.parse(split.body) as Doc);
  const baseModel = local === undefined
    ? resolveBaseModel(model.id, labs)
    : (existing?.base_model as string | undefined);
  const lab = await readLab(baseModel);
  const kind = kindOf(model, lab);
  const doc = buildDoc(model, baseModel, lab, existing);

  if (existing !== undefined && stable(existing) === stable(doc)) {
    summary.unchanged++;
    continue;
  }

  const header = split?.header && split.header.length > 0
    ? split.header
    : headerFor(model, kind, baseModel);
  const content = `${header}\n${formatModelV2(doc)}`;

  if (existing === undefined) {
    summary.added.push({
      id,
      relative,
      baseModel,
      standalone: baseModel === undefined,
    });
  } else {
    summary.updated.push({
      id,
      relative,
      baseModel,
      standalone: baseModel === undefined,
    });
  }

  if (!dryRun) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content);
  }
}

for (const removal of removals) {
  summary.removed.push({ id: removal.id, relative: `${removal.id}.toml` });
  if (!dryRun) await rm(removal.file, { force: true });
}

// The provider comment said only Chat Completions was cataloged; fix it once
// embeddings are part of the catalog.
if (models.some((model) => kindOf(model, undefined) === "embedding")) {
  const file = path.join(root, PROVIDER_TOML);
  try {
    const text = await readFile(file, "utf8");
    const oldComment = `# OpenAI-compatible Chat Completions on sovereign German infrastructure.
# The same host also serves /v1/responses, /anthropic/v1/messages and
# /v1/embeddings, but only the Chat Completions surface is cataloged here.`;
    const newComment = `# OpenAI-compatible Chat Completions and Embeddings on sovereign German infrastructure.
# The same host also serves /v1/responses and /anthropic/v1/messages, but only
# the Chat Completions and Embeddings surfaces are cataloged here.`;
    if (text.includes(oldComment)) {
      summary.providerChanged = true;
      if (!dryRun) await writeFile(file, text.replace(oldComment, newComment));
    }
  } catch {
    // The provider file is optional for the sync; a missing one is reported by validate.
  }
}

if (summary.added.some((change) => change.standalone)) {
  summary.warnings.push(
    "Some new models have no matching models/ lab file; their metadata was generated from the catalog API. Review them before merging.",
  );
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function table(changes: Change[]) {
  if (changes.length === 0) return ["_None._"];
  const lines = ["| model | base_model |", "| --- | --- |"];
  for (const change of changes) {
    lines.push(`| \`${change.id}\` | ${change.baseModel === undefined ? "_(standalone)_" : `\`${change.baseModel}\``} |`);
  }
  return lines;
}

const report = [
  "# TrustedTokens catalog sync",
  "",
  `Source: ${API_URL} (accessed ${accessed}).`,
  `Models returned: ${summary.remote}.`,
  "",
  `## Added (${summary.added.length})`,
  "",
  ...table(summary.added),
  "",
  `## Removed (${summary.removed.length})`,
  "",
  ...(summary.removed.length === 0
    ? ["_None._"]
    : summary.removed.map((change) => `- \`${change.id}\``)),
  "",
  `## Updated (${summary.updated.length})`,
  "",
  ...table(summary.updated),
  "",
  `Unchanged: ${summary.unchanged}.`,
  "",
  "Prices are omitted: the host publishes EUR per 1M tokens, and the catalog's cost tables are USD.",
  ...(summary.providerChanged ? ["", "`providers/trustedtokens/provider.toml` was updated to describe the cataloged surfaces."] : []),
  ...(summary.warnings.length === 0
    ? []
    : ["", "## Warnings", "", ...summary.warnings.map((warning) => `- ${warning}`)]),
  "",
].join("\n");

if (reportPath !== undefined) {
  await mkdir(path.dirname(reportPath), { recursive: true });
  await writeFile(reportPath, report);
}

console.log(
  `TrustedTokens: ${summary.added.length} added, ${summary.removed.length} removed, ${summary.updated.length} updated, ${summary.unchanged} unchanged${dryRun ? " (dry run)" : ""}.`,
);
for (const change of summary.added) console.log(`  + ${change.relative}${change.baseModel === undefined ? " (standalone)" : ` -> ${change.baseModel}`}`);
for (const change of summary.removed) console.log(`  - ${change.relative}`);
for (const change of summary.updated) console.log(`  ~ ${change.relative}`);
