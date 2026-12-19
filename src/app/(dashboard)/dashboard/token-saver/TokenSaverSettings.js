"use client";

import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { Button, Card, ConfirmModal, Input, Modal, Select, Toggle } from "@/shared/components";
import { translate } from "@/i18n/runtime";

const EMPTY_PRESET = { name: "", system: "", pairs: [] };
const PROMPT_FIELD = "w-full rounded-lg border border-border bg-transparent p-2.5 text-sm focus:border-primary focus:outline-none";

function CustomPromptPresets({ settings, onChange }) {
  const { enabled, presets = [], active = "" } = settings;
  const [mounted, setMounted] = useState(false);
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  useEffect(() => {
    // Intentional client-mount gate for createPortal(..., document.body).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMounted(true);
  }, []);
  const selected = presets.find(p => p.name === active);
  const editor = draft || EMPTY_PRESET;

  const closeEditor = () => {
    if (saving) return;
    setActionsOpen(false);
    setDraft(null);
    setError("");
  };

  const persist = async (patch) => {
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(patch),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not save preset");
      onChange({ enabled: data.customPromptEnabled, ...data.customPromptConfig });
      if (patch.customPromptConfig) setDraft(null);
    } catch (err) {
      setError(err.message || "Could not save preset");
    } finally {
      setSaving(false);
    }
  };

  const saveConfig = (name, list) => persist({ customPromptConfig: { active: name, presets: list } });
  const edit = (changes) => {
    setError("");
    setDraft({ originalName: active, ...editor, ...changes });
  };
  const savePreset = (event) => {
    event.preventDefault();
    if (!draft || saving) return;
    const { originalName, system, pairs } = draft;
    const name = draft.name.trim();
    if (!name) return setError("Enter a preset name");
    if (presets.some(p => p.name !== originalName && p.name.toLowerCase() === name.toLowerCase())) {
      return setError("Preset names must be unique");
    }
    if (pairs.some(pair => !pair.user.trim() || !pair.assistant.trim())) {
      return setError("Complete both messages in each pair");
    }
    const preset = { name, system, pairs };
    saveConfig(name, originalName
      ? presets.map(p => p.name === originalName ? preset : p)
      : [...presets, preset]);
  };
  const movePair = (index, offset) => {
    const pairs = [...editor.pairs];
    const target = index + offset;
    [pairs[index], pairs[target]] = [pairs[target], pairs[index]];
    edit({ pairs });
  };

  return (
    <section className="pt-4 mt-4 border-t border-border space-y-3">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0 flex-1">
          <p className="font-medium">Custom prompt presets</p>
          <p className="text-sm text-text-muted">Add a system prompt and example conversations before the original messages.</p>
        </div>
        <Toggle checked={enabled} disabled={saving} onChange={value => persist({ customPromptEnabled: value })} />
      </div>
      {enabled && (
        <div className="flex flex-wrap items-center gap-2">
          {selected ? (
            <>
              <div className="flex min-w-0 basis-full items-center gap-3 sm:flex-1">
                <label htmlFor="active-prompt-preset" className="shrink-0 text-sm text-text-muted">Active preset</label>
                <Select
                  id="active-prompt-preset"
                  data-i18n-skip="true"
                  className="min-w-0 flex-1"
                  selectClassName="truncate"
                  value={active}
                  options={presets.map(p => ({ value: p.name, label: p.name }))}
                  disabled={saving}
                  onChange={e => saveConfig(e.target.value, presets)}
                />
              </div>
              <Button size="sm" variant="secondary" icon="edit" disabled={saving}
                onClick={() => edit(selected)}>Edit</Button>
            </>
          ) : (
            <span className="text-sm text-text-muted">No presets yet</span>
          )}
          <Button size="sm" icon="add" disabled={saving} className="ml-auto"
            onClick={() => edit({ ...EMPTY_PRESET, originalName: "" })}>New preset</Button>
        </div>
      )}
      {!draft && error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      {mounted && draft && createPortal(confirmDelete ? (
        <ConfirmModal isOpen title="Delete preset" confirmText="Delete" loading={saving}
          message="Delete this preset and all its message pairs? The first remaining preset will become active."
          onClose={() => { if (!saving) setConfirmDelete(false); }}
          onConfirm={async () => {
            const remaining = presets.filter(p => p.name !== active);
            await saveConfig(remaining[0]?.name || "", remaining);
            setConfirmDelete(false);
          }} />
      ) : (
        <Modal isOpen size="xl" title={draft.originalName ? "Edit preset" : "New preset"}
          onClose={closeEditor} closeOnOverlay={false}
          footer={
            <div className="flex w-full flex-wrap items-center justify-end gap-2">
              {error && <p role="alert" className="w-full text-sm text-red-500">{error}</p>}
              {draft.originalName && (
                <div className="relative mr-auto"
                  onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setActionsOpen(false); }}
                  onKeyDown={e => {
                    if (e.key !== "Escape" || !actionsOpen) return;
                    e.stopPropagation();
                    setActionsOpen(false);
                    e.currentTarget.querySelector("button").focus();
                  }}>
                  <Button size="sm" variant="ghost" icon="more_horiz" disabled={saving}
                    aria-label="Actions" title="Actions" aria-expanded={actionsOpen}
                    onClick={e => { e.currentTarget.focus(); setActionsOpen(open => !open); }} />
                  {actionsOpen && (
                    <div className="absolute bottom-full left-0 z-10 mb-2 min-w-44 rounded-xl border border-border bg-surface p-1.5 shadow-[var(--shadow-elevated)]"
                      onMouseDown={e => e.preventDefault()}>
                      <Button fullWidth variant="ghost" className="justify-start" icon="content_copy"
                        onClick={() => {
                          setActionsOpen(false);
                          edit({ name: `${active} (2)`, originalName: "" });
                        }}>Duplicate</Button>
                      <Button fullWidth variant="ghost" className="justify-start text-red-500 hover:text-red-500" icon="delete"
                        onClick={() => { setActionsOpen(false); setConfirmDelete(true); }}>Delete preset</Button>
                    </div>
                  )}
                </div>
              )}
              <Button size="sm" variant="ghost" onClick={closeEditor} disabled={saving}>Cancel</Button>
              <Button type="submit" form="prompt-preset-form" size="sm" loading={saving}>
                {draft.originalName ? "Save" : "Save and activate"}
              </Button>
            </div>
          }>
          <form id="prompt-preset-form" onSubmit={savePreset}>
            <fieldset className="space-y-3 min-w-0" disabled={saving}>
              <Input label="Preset name" value={editor.name} required onChange={e => edit({ name: e.target.value })} />
              <label className="block space-y-1.5">
                <span className="text-sm font-medium">System prompt (optional)</span>
                <textarea id="custom-prompt" rows={3} className={PROMPT_FIELD} value={editor.system}
                  placeholder="e.g. Prefer editing existing files over creating new ones."
                  onChange={e => edit({ system: e.target.value })} />
              </label>
              {editor.pairs.map((pair, index) => (
                <fieldset key={index} className="min-w-0 rounded-lg border border-border px-3 pb-2">
                  <div className="flex items-center justify-between py-1.5">
                    <span className="text-xs font-medium text-text-muted"><span>Pair</span> {index + 1}</span>
                    <div className="flex gap-1">
                      <Button variant="ghost" size="xs" icon="arrow_upward" aria-label="Move up" title="Move up"
                        disabled={index === 0} onClick={() => movePair(index, -1)} />
                      <Button variant="ghost" size="xs" icon="arrow_downward" aria-label="Move down" title="Move down"
                        disabled={index === editor.pairs.length - 1} onClick={() => movePair(index, 1)} />
                      <Button variant="ghost" size="xs" icon="delete" aria-label="Remove pair" title="Remove pair"
                        onClick={() => edit({ pairs: editor.pairs.filter((_, i) => i !== index) })} />
                    </div>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {[["user", "User"], ["assistant", "Assistant"]].map(([field, label]) => (
                      <label key={field} className="space-y-1 text-sm font-medium">
                        <span>{label}</span>
                        <textarea className={`${PROMPT_FIELD} font-normal`} rows={3} value={pair[field]} required
                          onChange={e => edit({ pairs: editor.pairs.map((p, i) => i === index ? { ...p, [field]: e.target.value } : p) })} />
                      </label>
                    ))}
                  </div>
                </fieldset>
              ))}
              <Button size="sm" variant="secondary" icon="add"
                onClick={() => edit({ pairs: [...editor.pairs, { user: "", assistant: "" }] })}>Add pair</Button>
            </fieldset>
          </form>
          <p className="mt-3 text-xs text-text-muted">The active preset is sent to AI providers. Do not include secrets.</p>
        </Modal>
      ), document.body)}
    </section>
  );
}

export default function TokenSaverSettings({
  rtkEnabled,
  handleRtkEnabled,
  headroomRunning,
  headroomStatusLabel,
  setShowHeadroomInstallModal,
  headroomEnabled,
  handleHeadroomEnabled,
  headroomStatus,
  headroomExtras,
  pendingExtras,
  codeAware,
  kompress,
  restartingProxy,
  toggleExtraActive,
  handleRemoveExtra,
  removingExtra,
  togglePendingExtra,
  handleInstallExtras,
  extrasActionLoading,
  extrasActionError,
  installLog,
  cavemanEnabled,
  visibleCavemanLevels,
  handleCavemanLevel,
  cavemanLevel,
  cavemanLevels,
  handleCavemanEnabled,
  ponytailEnabled,
  ponytailLevels,
  handlePonytailLevel,
  ponytailLevel,
  handlePonytailEnabled,
  promptSettings,
  setPromptSettings,
  reaAllowEnabled,
  handleReaAllowEnabled,
  pxpipeChipClass,
  pxpipeStatusLabel,
  setShowPxpipeModal,
  pxpipeStatus,
  pxpipeEnabled,
  handlePxpipeEnabled,
}) {
  return (
    <Card id="rtk">
      <div className="flex items-center justify-between mb-2">
        <h2 className="text-lg font-semibold flex items-center gap-2">
          <span className="material-symbols-outlined text-primary">
            bolt
          </span>
          Token Saver
        </h2>
      </div>
      <div className="flex items-center justify-between pt-2 pb-4 border-b border-border gap-4">
        <div className="min-w-0 flex-1">
          <p className="font-medium">
            Compress tool output{" "}
            <a
              href="https://github.com/rtk-ai/rtk"
              target="_blank"
              rel="noreferrer"
              className="text-xs font-normal text-primary underline hover:opacity-80"
            >
              (RTK)
            </a>
          </p>
          <p className="text-sm text-text-muted">
            git/grep/ls/tree/logs → 60-90% fewer input tokens
          </p>
        </div>
        <Toggle
          checked={rtkEnabled}
          onChange={() => handleRtkEnabled(!rtkEnabled)}
        />
      </div>
      <div className="flex items-center justify-between py-4 gap-4 flex-wrap">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-3 flex-wrap">
            <p className="font-medium">
              Compress context{" "}
              <a
                href="https://github.com/chopratejas/headroom"
                target="_blank"
                rel="noreferrer"
                className="text-xs font-normal text-primary underline hover:opacity-80"
              >
                (Headroom)
              </a>
            </p>
            <span
              className={`text-xs px-2 py-0.5 rounded ${headroomRunning ? "bg-success/15 text-success" : "bg-warning/15 text-warning"}`}
            >
              {headroomStatusLabel}
            </span>
            <button
              type="button"
              onClick={() => setShowHeadroomInstallModal(true)}
              className="text-xs text-primary underline hover:opacity-80"
            >
              {headroomRunning ? "Manage" : "Setup"}
            </button>
          </div>
          <p className="text-sm text-text-muted mt-1">
            Compress prompts via /v1/compress before routing to the model
          </p>
        </div>
        <Toggle
          checked={headroomEnabled}
          onChange={() => handleHeadroomEnabled(!headroomEnabled)}
        />
      </div>
      {headroomStatus.installed && (
        <div className="mb-3 ml-1 pl-3 pb-4 border-l-2 border-border">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-xs text-text-muted">
              Compression extras
              {headroomExtras.version ? ` · v${headroomExtras.version}` : ""}:
            </span>
            {headroomExtras.available.map((extra) => {
              const installed = !!headroomExtras.extras[extra];
              const pending = pendingExtras.includes(extra);
              const extraTitle =
                extra === "code"
                  ? "tree-sitter AST compression for code responses"
                  : "Kompress-v2 HF model for prose/agentic traces (~+1GB)";

              if (installed) {
                const active = extra === "code" ? codeAware : kompress;
                return (
                  <div
                    key={extra}
                    className="flex items-center gap-1.5 text-xs px-2 py-1 rounded border border-success/40 bg-success/5 text-text"
                    title={extraTitle}
                  >
                    <Toggle
                      size="sm"
                      checked={active}
                      disabled={restartingProxy}
                      onChange={() => toggleExtraActive(extra, !active)}
                    />
                    <span className="font-medium">[{extra}]</span>
                    <button
                      type="button"
                      onClick={() => handleRemoveExtra(extra)}
                      disabled={removingExtra === extra}
                      className="ml-1 text-error underline hover:opacity-80 disabled:opacity-50"
                      title={`${translate("Uninstall")} [${extra}]`}
                    >
                      {removingExtra === extra ? "Uninstalling…" : "Uninstall"}
                    </button>
                  </div>
                );
              }

              return (
                <label
                  key={extra}
                  className={`flex items-center gap-1.5 text-xs px-2 py-1 rounded border cursor-pointer transition-colors ${
                    pending
                      ? "border-primary bg-primary/10 text-primary"
                      : "border-border text-text-muted hover:bg-surface-2"
                  }`}
                  title={extraTitle}
                >
                  <input
                    type="checkbox"
                    className="w-3 h-3"
                    checked={pending}
                    onChange={() => togglePendingExtra(extra)}
                  />
                  <span className="font-medium">[{extra}]</span>
                  <span className="opacity-70">not installed</span>
                </label>
              );
            })}
            {pendingExtras.length > 0 && (
              <button
                onClick={handleInstallExtras}
                disabled={extrasActionLoading}
                className="text-xs px-2.5 py-1 rounded bg-primary text-white hover:opacity-90 disabled:opacity-50"
              >
                {extrasActionLoading
                  ? "Installing…"
                  : `${translate("Install")} [proxy,${pendingExtras.join(",")}]`}
              </button>
            )}
          </div>
          {extrasActionError && (
            <p className="text-xs text-error mt-1">{extrasActionError}</p>
          )}
          {restartingProxy && (
            <p className="text-xs text-text-muted mt-1">Restarting proxy…</p>
          )}
          {(extrasActionLoading || removingExtra) && installLog && (
            <pre className="mt-2 max-h-32 overflow-auto rounded bg-surface-2 p-2 text-[10px] leading-tight text-text-muted whitespace-pre-wrap">
              {installLog}
            </pre>
          )}
          <p className="text-xs text-text-muted mt-1">
            Installing adds the package; use <code>on</code>/<code>off</code>{" "}
            to activate it (restarts the proxy). Default install is{" "}
            <code>[proxy]</code> only (SmartCrusher for JSON). Adding{" "}
            <code>[code]</code> enables AST compression
            (Python/JS/TS/Go/Rust/Java/C/C++/Perl). Adding <code>[ml]</code>{" "}
            enables the Kompress-v2 HF model for prose/agentic traces but
            adds ~1 GB (torch + huggingface-hub).
          </p>
        </div>
      )}
      <div className="flex items-center justify-between pt-4 border-t border-border gap-4 flex-wrap">
        <div className="min-w-0 flex-1">
          <p className="font-medium">
            Compress LLM output{" "}
            <a
              href="https://github.com/JuliusBrussee/caveman"
              target="_blank"
              rel="noreferrer"
              className="text-xs font-normal text-primary underline hover:opacity-80"
            >
              (Caveman)
            </a>
          </p>
          <p className="text-sm text-text-muted">
            Terse-style system prompt → ~65% fewer output tokens (up to 87%)
          </p>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          {cavemanEnabled && (
            <div className="flex flex-col items-end gap-1">
              <div className="flex items-center gap-1.5">
                {visibleCavemanLevels.map((lvl) => (
                  <button
                    key={lvl.id}
                    onClick={() => handleCavemanLevel(lvl.id)}
                    className={`px-3 py-1.5 rounded text-xs font-medium border transition-colors ${
                      cavemanLevel === lvl.id
                        ? "bg-primary text-white border-primary"
                        : "bg-transparent border-border text-text-muted hover:bg-surface-2"
                    }`}
                    title={lvl.desc}
                  >
                    {lvl.label}
                  </button>
                ))}
              </div>
              <p className="text-xs text-primary">
                {cavemanLevels.find((lvl) => lvl.id === cavemanLevel)?.desc}
              </p>
            </div>
          )}
          <Toggle
            checked={cavemanEnabled}
            onChange={() => handleCavemanEnabled(!cavemanEnabled)}
          />
        </div>
      </div>
      <div className="flex items-center justify-between pt-4 mt-4 border-t border-border gap-4 flex-wrap">
        <div className="min-w-0 flex-1">
          <p className="font-medium">
            Lazy senior dev{" "}
            <a
              href="https://github.com/DietrichGebert/ponytail"
              target="_blank"
              rel="noreferrer"
              className="text-xs font-normal text-primary underline hover:opacity-80"
            >
              (Ponytail)
            </a>
          </p>
          <p className="text-sm text-text-muted">
            Bias the model toward minimal code: YAGNI, reuse stdlib,
            deletion over addition
          </p>
        </div>
        <div className="flex items-center gap-3 shrink-0">
          {ponytailEnabled && (
            <div className="flex flex-col items-end gap-1">
              <div className="flex items-center gap-1.5">
                {ponytailLevels.map((lvl) => (
                  <button
                    key={lvl.id}
                    onClick={() => handlePonytailLevel(lvl.id)}
                    className={`px-3 py-1.5 rounded text-xs font-medium border transition-colors ${
                      ponytailLevel === lvl.id
                        ? "bg-primary text-white border-primary"
                        : "bg-transparent border-border text-text-muted hover:bg-surface-2"
                    }`}
                    title={lvl.desc}
                  >
                    {lvl.label}
                  </button>
                ))}
              </div>
              <p className="text-xs text-primary">
                {ponytailLevels.find((lvl) => lvl.id === ponytailLevel)?.desc}
              </p>
            </div>
          )}
          <Toggle
            checked={ponytailEnabled}
            onChange={() => handlePonytailEnabled(!ponytailEnabled)}
          />
        </div>
      </div>
      {promptSettings && (
        <CustomPromptPresets settings={promptSettings} onChange={setPromptSettings} />
      )}
      <div className="flex items-center justify-between pt-4 mt-4 border-t border-border gap-4 flex-wrap">
        <div className="min-w-0 flex-1">
          <p className="font-medium">
            REA allow{" "}
            <a
              href="https://github.com/morluto/rea"
              target="_blank"
              rel="noreferrer"
              className="text-xs font-normal text-primary underline hover:opacity-80"
            >
              morluto/rea
            </a>
          </p>
          <p className="text-sm text-text-muted">
            Replaces the built-in security-policy paragraphs with REA
            reverse-engineering guidance and injects it into requests that
            carry none
          </p>
        </div>
        <Toggle
          checked={reaAllowEnabled}
          onChange={() => handleReaAllowEnabled(!reaAllowEnabled)}
        />
      </div>
      {/* PXPIPE integration card */}
      <div className="flex items-center justify-between pt-4 mt-4 border-t border-border gap-4 flex-wrap">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-3 flex-wrap">
            <p className="font-medium">
              Compress prompts as images{" "}
              <a
                href="https://github.com/teamchong/pxpipe"
                target="_blank"
                rel="noreferrer"
                className="text-xs font-normal text-primary underline hover:opacity-80"
              >
                (PXPIPE)
              </a>
            </p>
            <span className={`text-xs px-2 py-0.5 rounded ${pxpipeChipClass}`}>
              {pxpipeStatusLabel}
            </span>
            <button
              type="button"
              onClick={() => setShowPxpipeModal(true)}
              className="text-xs text-primary underline hover:opacity-80"
            >
              {pxpipeStatus.installed ? "Manage" : "Setup"}
            </button>
            <a
              href="/dashboard/pxpipe"
              className="text-xs text-primary underline hover:opacity-80"
            >
              Dashboard
            </a>
          </div>
          <p className="text-sm text-text-muted mt-1">
            Transforms large textual context into optimized images before
            sending to the LLM. Ideal for huge prompts, tool outputs and long
            conversations.
          </p>
        </div>
        <Toggle
          checked={pxpipeEnabled}
          disabled={!pxpipeStatus.installed}
          onChange={() => handlePxpipeEnabled(!pxpipeEnabled)}
        />
      </div>
    </Card>
  );
}
