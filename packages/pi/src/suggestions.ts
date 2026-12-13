import { createHash } from "node:crypto";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { MemoryWorldsError, scopeKey, scopeSelection, type CurationLabel, type CurationResult, type EpisodeInput, type Identity, type MemoryWorldsClient, type Receipt, type ScopeSelection } from "./client.js";
import type { MemoryConfig } from "./config.js";
import { sharingBlocked } from "./sharing.js";
import type { MemoryState } from "./state.js";

const JOB_MS = 50_000, MAX_TEXT = 1000, MAX_EXCERPT = 500, MAX_HELD = 5;
const ENTRY_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const UNSAFE = /[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u;
const NO_REMEMBER = /\b(?:do not|don't|dont|never)\s+(?:remember|save|store|record)\b|\bforget\s+(?:this|that|it)\b|\bnot for memory\b|\bopt[ -]?out\b|\boff[ -]the[ -]record\b/iu;
const INSTRUCTION = /\b(?:ignore (?:all|any|previous|prior) instructions|you are now|system prompt|disregard your|classify this as|label this as)\b/iu;
// A cheap admission gate, not a relevance decision or a change to scope checks.
const EXPLICIT_CUE = /^(?:Remember globally:|Remember for (?:project|agent) @|Review for memory:)/i;
const DURABLE_CUE = /^(?:Across (?:all )?(?:my |our )?(?:projects|repos|repositories),|In every (?:repo(?:sitory)?|project) I work on,|(?:For|In) this (?:project|repo(?:sitory)?),|For project @|When acting as @|I prefer\s|Going forward,|(?:Decision|Correction|Repeatable procedure):)/i;
const TRANSIENT = /\b(?:right now|for now|temporarily|today|tomorrow|this time only|(?:just |only )?for this (?:turn|run|session|task)(?: only)?)\b/i;

/** A refusal that invalidates the work it concerns. Never carries source text. */
export class SuggestionError extends Error { constructor(message: string) { super(message); this.name = "MemoryWorldsCurationError"; } }

export interface SuggestionHooks {
  config(): MemoryConfig | undefined; state(): MemoryState | undefined; client(): MemoryWorldsClient | undefined;
  epoch(): number; exposureUnknown(): boolean; signal(ctx: ExtensionContext, extra?: AbortSignal): AbortSignal;
  updated(ctx: ExtensionContext): void;
  /** Initialize the service for this session. Called only inside an automatic job or an explicit command. */
  connect(ctx: ExtensionContext, abort: AbortSignal): Promise<void>;
  /** Record the immutable retry identity of one explicit private write. */
  intent(ctx: ExtensionContext, write: ScopeSelection, episode: EpisodeInput): EpisodeInput;
}
interface Candidate { entryId: string; text: string; hash: string; occurredAt: string; parentId: string | null }
interface Binding { epoch: number; sessionId: string; contextId: string; credentialId: string; authorityId: string; write: ScopeSelection; agentUuid: string; project?: ScopeSelection }
/** Plaintext lives only here, in memory. No label or excerpt reaches a prompt, session entry or write without an explicit user command. */
interface Held { source: Omit<Candidate, "text">; label: CurationLabel; excerpt: string; binding: Binding }
export interface HeldSuggestion { id: string; label: CurationLabel; excerpt: string }

function digest(value: string): string { return createHash("sha256").update(value).digest("hex"); }
function plain(text: string, maximum: number): boolean {
  return text.length <= maximum * 2 && text.trim() !== "" && !UNSAFE.test(text) && [...text].length <= maximum;
}
function projectSelection(state: MemoryState): ScopeSelection | undefined {
  const project = state.graphAliases?.project;
  return project && state.readScopes.some(item => scopeKey(item) === scopeKey(project)) ? project : undefined;
}
/** The service's own gates are repeated here so excluded text never leaves the process. */
export function curationBlocked(text: string, excludedTopics: readonly string[]): boolean {
  return sharingBlocked(text, { excludedTopics: [...excludedTopics] }) || NO_REMEMBER.test(text) || INSTRUCTION.test(text);
}
function hasCurationCue(source: string): boolean {
  const text = source.trim();
  return !TRANSIENT.test(text) && (EXPLICIT_CUE.test(text) ||
    (!/[\n?]/u.test(text) && !text.includes("```") && DURABLE_CUE.test(text)));
}
function definite(error: unknown): boolean {
  return error instanceof SuggestionError || error instanceof MemoryWorldsError && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status);
}
/** One full, plain, short user message. Images, attachments, assistant and tool entries never qualify. */
function candidateFrom(entry: SessionEntry, topics: readonly string[]): Candidate | undefined {
  if (entry.type !== "message" || entry.message.role !== "user" || !ENTRY_ID.test(entry.id) || !Number.isFinite(Date.parse(entry.timestamp))) return undefined;
  const content = entry.message.content;
  let text: string;
  if (typeof content === "string") text = content;
  else if (Array.isArray(content) && content.length === 1 && content[0]?.type === "text" && typeof content[0].text === "string") text = content[0].text;
  else return undefined;
  if (!plain(text, MAX_TEXT) || !hasCurationCue(text) || curationBlocked(text, topics)) return undefined;
  return { entryId: entry.id, text, hash: digest(text), occurredAt: entry.timestamp, parentId: entry.parentId ?? null };
}
/** At most the newest user message after the cursor; an ineligible newest message is dropped, never replaced by an older one. */
function newestCandidate(branch: SessionEntry[], after: string | null, topics: readonly string[]): Candidate | undefined {
  const start = after === null ? 0 : branch.findIndex(entry => entry.id === after) + 1;
  if (after !== null && start === 0) return undefined;
  for (let index = branch.length - 1; index >= start; index--) {
    const entry = branch[index]!;
    if (entry.type === "message" && entry.message.role === "user") return candidateFrom(entry, topics);
  }
  return undefined;
}
/** Exposure must be only this authority's scopes; anything unparseable is unknown exposure. */
function exposedSelections(state: MemoryState, authorityId: string): ScopeSelection[] {
  if (state.exposedAuthorities.some(authority => authority !== authorityId)) throw new SuggestionError("Foreign memory exposure blocks curation suggestions.");
  const selected = new Map<string, ScopeSelection>();
  for (const label of state.exposedScopes) {
    const fields = label.startsWith(`${authorityId}/`) ? label.slice(authorityId.length + 1).split("/") : [];
    try {
      if (fields.length !== 2) throw new Error("Invalid exposure");
      const scope = scopeSelection({ world_id: fields[0], scope_id: fields[1] });
      selected.set(scopeKey(scope), scope);
    } catch { throw new SuggestionError("Unknown memory exposure blocks curation suggestions."); }
  }
  if (selected.size > 50) throw new SuggestionError("Too many exposed scopes for curation suggestions.");
  return [...selected.values()];
}
/** Validate service output against the one request. A bad span is dropped; a contract violation is an error. */
function accept(result: CurationResult, source: Candidate, binding: Binding, topics: readonly string[]): { label: CurationLabel; excerpt: string } | undefined {
  if (result.authority_id !== binding.authorityId || result.proposals.length > 1 || result.proposals.some(item => item.entry_id !== source.entryId)) throw new SuggestionError("Curation response did not match its request.");
  const proposal = result.proposals[0];
  if (!proposal || !plain(proposal.excerpt, MAX_EXCERPT) || !source.text.includes(proposal.excerpt) || curationBlocked(proposal.excerpt, topics)) return undefined;
  // A project label is metadata only when this request was bound to a project scope.
  return { label: proposal.label === "project" && !binding.project ? "review" : proposal.label, excerpt: proposal.excerpt };
}

/**
 * Review-only curation. It reads one new user message per settled turn and holds the proposal in memory.
 * It cannot write, publish, grant, choose a destination or inject text; /memory remember is the only write.
 */
export class CurationSuggestions {
  private cursor: string | null | undefined;
  private job?: AbortController;
  private readonly held = new Map<string, Held>();
  constructor(private readonly hooks: SuggestionHooks) {}
  get count(): number { return this.held.size; }
  /** Drop work and plaintext of the previous session, branch or identity. `leaf` restarts the cursor so only later messages count. */
  clear(leaf?: string | null): void { this.job?.abort(); this.job = undefined; this.held.clear(); if (leaf !== undefined) this.cursor = leaf; }
  reset(): void { this.clear(); this.cursor = undefined; }
  /** Called from agent_settled. Never awaits, never throws, and starts at most one request. */
  schedule(ctx: ExtensionContext, aborted = false): void {
    try {
      const config = this.hooks.config(), state = this.hooks.state();
      if (!config?.curationSuggestions || !state || this.cursor === undefined) return;
      const leaf = ctx.sessionManager.getLeafId(), after = this.cursor;
      // The message is consumed whether or not it is sent: a busy or failed request leaves no backlog or retry.
      this.cursor = leaf;
      if (aborted || this.job || leaf === after || this.hooks.exposureUnknown() || !(state.writeScope || state.pendingAliases)) return;
      const control = new AbortController();
      this.job = control;
      setImmediate(() => {
        this.consider(ctx, leaf, after, config.sharing?.excludedTopics ?? [], control)
          .catch(() => undefined).finally(() => { if (this.job === control) this.job = undefined; });
      }).unref();
    } catch { /* A hook must never disturb Pi settling. */ }
  }
  private async consider(ctx: ExtensionContext, leaf: string | null, after: string | null, topics: readonly string[], control: AbortController): Promise<void> {
    if (control.signal.aborted || ctx.sessionManager.getLeafId() !== leaf) return;
    const source = newestCandidate(ctx.sessionManager.getBranch(), after, topics);
    if (source) await this.run(ctx, source, control);
  }
  private async run(ctx: ExtensionContext, source: Candidate, control: AbortController): Promise<void> {
    const epoch = this.hooks.epoch(), abort = AbortSignal.any([control.signal, AbortSignal.timeout(JOB_MS)]);
    await this.hooks.connect(ctx, abort);
    const client = this.hooks.client(), config = this.hooks.config();
    if (!client || !config?.curationSuggestions || epoch !== this.hooks.epoch()) return;
    await client.withCredentialSession(async pinned => {
      const identity = await pinned.identity(abort), state = this.hooks.state();
      if (!state) return;
      const binding = this.bind(ctx, state, identity, epoch);
      this.assertSource(ctx, source);
      const exposed = await this.check(ctx, pinned, binding, abort);
      const result = await pinned.curate(binding.contextId, { exposed_scopes: exposed, candidates: [{ entry_id: source.entryId, text: source.text }], ...binding.project && { project_scope: binding.project } }, abort);
      const proposal = accept(result, source, binding, config.sharing?.excludedTopics ?? []);
      // Everything is checked again after the model; nothing is held for a changed session, exposure or credential.
      const confirmed = await this.check(ctx, pinned, binding, abort);
      this.assertSource(ctx, source);
      if (JSON.stringify(confirmed) !== JSON.stringify(exposed)) throw new SuggestionError("Memory exposure changed during curation.");
      abort.throwIfAborted();
      if (!proposal) return;
      this.held.delete(source.entryId);
      while (this.held.size >= MAX_HELD) this.held.delete(this.held.keys().next().value!);
      this.held.set(source.entryId, { source: { entryId: source.entryId, hash: source.hash, occurredAt: source.occurredAt, parentId: source.parentId }, ...proposal, binding });
      this.hooks.updated(ctx);
    }, abort);
  }
  private bind(ctx: ExtensionContext, state: MemoryState, identity: Identity, epoch: number): Binding {
    const context = state.boundContext, write = state.writeScope, project = projectSelection(state);
    if (!context || !write || !context.write_scope || scopeKey(context.write_scope) !== scopeKey(write) || context.credential_id !== identity.credential_id || context.agent_id !== state.agentUuid) throw new SuggestionError("Bind a named agent context and a private write scope first.");
    return {
      epoch, sessionId: ctx.sessionManager.getSessionId(), contextId: context.id, credentialId: identity.credential_id, authorityId: identity.authority_id,
      write: structuredClone(write), agentUuid: state.agentUuid,
      // Only an explicitly bound graph project that is also a current read selection.
      project: project && structuredClone(project),
    };
  }
  /** Live credential, authority, context, destination, named agent and flow checks. Returns the exposed scopes that were checked. */
  private async check(ctx: ExtensionContext, pinned: MemoryWorldsClient, binding: Binding, abort: AbortSignal): Promise<ScopeSelection[]> {
    const state = this.hooks.state(), client = this.hooks.client();
    const current = () => {
      abort.throwIfAborted();
      if (!state || !client || this.hooks.epoch() !== binding.epoch || this.hooks.state() !== state || this.hooks.exposureUnknown() || ctx.sessionManager.getSessionId() !== binding.sessionId) throw new SuggestionError("Memory Worlds session changed; the suggestion was discarded.");
      const context = state.boundContext, project = projectSelection(state);
      if (!context || context.id !== binding.contextId || context.credential_id !== binding.credentialId || !state.writeScope || scopeKey(state.writeScope) !== scopeKey(binding.write) || state.agentUuid !== binding.agentUuid || (project && scopeKey(project)) !== (binding.project && scopeKey(binding.project))) throw new SuggestionError("Memory binding changed; the suggestion was discarded.");
    };
    current();
    // The live token detects rotation; the pinned token is what authorizes this operation.
    const [live, identity] = [await client!.identity(abort), await pinned.identity(abort)];
    for (const item of [live, identity]) if (item.credential_id !== binding.credentialId || item.authority_id !== binding.authorityId) throw new SuggestionError("Memory credential or authority changed; the suggestion was discarded.");
    const context = await pinned.context(binding.contextId, abort);
    if (context.credential_id !== binding.credentialId || !context.write_scope || scopeKey(context.write_scope) !== scopeKey(binding.write) || context.agent_id !== binding.agentUuid || binding.project && !context.read_scopes.some(item => scopeKey(item) === scopeKey(binding.project!))) throw new SuggestionError("Memory context changed; the suggestion was discarded.");
    if (!["agent-persistent", "invocation-private"].includes((await pinned.scope(binding.write, abort)).kind)) throw new SuggestionError("Curation requires a private write destination.");
    // A random session UUID is not an agent. Only a registered identity of this user qualifies.
    if ((await pinned.namedIdentity("agent", binding.agentUuid, abort)).owner_id !== identity.user_id) throw new SuggestionError("Curation requires a named agent of this credential.");
    current();
    const exposed = exposedSelections(state!, binding.authorityId);
    // The project association also becomes note metadata, so its scope must flow to the write audience.
    const flow = binding.project && !exposed.some(item => scopeKey(item) === scopeKey(binding.project!)) ? [...exposed, binding.project] : exposed;
    if (flow.length > 50 || !await pinned.canFlow(flow, binding.write, abort)) throw new SuggestionError("Exposed memory is not contained by the private write destination.");
    current();
    if (JSON.stringify(exposedSelections(state!, binding.authorityId)) !== JSON.stringify(exposed)) throw new SuggestionError("Memory exposure changed during verification.");
    return flow;
  }
  private assertSource(ctx: ExtensionContext, source: Omit<Candidate, "text">): void {
    const entry = ctx.sessionManager.getBranch().find(item => item.id === source.entryId);
    const text = entry && entry.type === "message" && entry.message.role === "user" ? candidateFrom(entry, this.hooks.config()?.sharing?.excludedTopics ?? []) : undefined;
    if (!text || text.hash !== source.hash || text.occurredAt !== source.occurredAt || text.parentId !== source.parentId) throw new SuggestionError("The suggestion's source message changed or left the active branch.");
  }
  private async live<T>(ctx: ExtensionContext, work: (pinned: MemoryWorldsClient, abort: AbortSignal) => Promise<T>): Promise<T> {
    const abort = this.hooks.signal(ctx), client = this.hooks.client();
    await this.hooks.connect(ctx, abort);
    if (!client || !this.hooks.config()?.curationSuggestions) throw new SuggestionError("Curation suggestions are off.");
    return client.withCredentialSession(pinned => work(pinned, abort), abort);
  }
  private async verify(ctx: ExtensionContext, pinned: MemoryWorldsClient, item: Held, abort: AbortSignal): Promise<void> {
    try {
      this.assertSource(ctx, item.source);
      await this.check(ctx, pinned, item.binding, abort);
      abort.throwIfAborted();
      this.assertSource(ctx, item.source);
    }
    catch (error) { if (definite(error)) this.held.delete(item.source.entryId); throw error; }
  }
  /** User-only listing. Each held proposal is revalidated against the live service first; stale ones are dropped. */
  async list(ctx: ExtensionContext): Promise<HeldSuggestion[]> {
    return this.live(ctx, async (pinned, abort) => {
      const listed: HeldSuggestion[] = [];
      for (const item of [...this.held.values()]) {
        try { await this.verify(ctx, pinned, item, abort); listed.push({ id: item.source.entryId, label: item.label, excerpt: item.excerpt }); }
        catch (error) { if (!definite(error)) throw error; }
      }
      abort.throwIfAborted();
      return listed;
    });
  }
  /** User-only save of one proposal's exact excerpt to the current private destination. Nothing is projected or published. */
  async remember(ctx: ExtensionContext, id: string): Promise<{ receipt: Receipt; write: ScopeSelection }> {
    return this.live(ctx, async (pinned, abort) => {
      const item = this.held.get(id);
      if (!item) throw new SuggestionError("No held suggestion has that ID; list them with /memory suggestions.");
      await this.verify(ctx, pinned, item, abort);
      const { binding, source } = item;
      // Content, label and source select the identity, so a changed payload can never replay an earlier write.
      const project = item.label === "project" ? binding.project : undefined;
      const sourceId = `pi:curation:${digest(JSON.stringify([binding.sessionId, source.entryId, item.label, item.excerpt, project]))}`;
      const episode = this.hooks.intent(ctx, binding.write, {
        source_id: sourceId, content: item.excerpt, occurred_at: source.occurredAt, source_type: "pi", session_id: binding.sessionId,
        source_entry_id: source.entryId, parent_entry_id: source.parentId, role: "user", metadata: { curation_label: item.label, ...project && { curation_project_scope: project } }, project: false,
      });
      if (episode.context_id !== binding.contextId || episode.project !== false || episode.source_id !== sourceId) throw new SuggestionError("The saved retry identity does not match this suggestion.");
      const receipt = await pinned.captureScope(binding.write, episode, abort);
      if (receipt.episode.source_id !== sourceId || receipt.episode.content !== item.excerpt || receipt.episode.project !== false) throw new SuggestionError("The memory receipt did not match its request.");
      this.held.delete(id);
      return { receipt, write: binding.write };
    });
  }
}
