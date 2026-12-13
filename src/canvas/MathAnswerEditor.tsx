import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { evaluateHandwrittenMath, evaluateLocalHandwrittenMath, hasHandwrittenMathOperation,
  needsHandwrittenMathBackend } from '../engine/handwrittenMath';
import type { MathNoteResult } from '../engine/mathNotes';
import { useInkStore } from '../store/useInkStore';
import type { WorkspaceSettings } from '../types/ink';

export function handwrittenMathOptions(settings: WorkspaceSettings) {
  return {
    preferredFormat: settings.mathResultFormat,
    backendUrl: settings.ocrBackendUrl,
    serverUrl: settings.serverUrl,
    authToken: settings.authToken,
  };
}

export function MathAnswerEditor({ expression, onResolve }: {
  expression: string;
  onResolve(answer: MathNoteResult): void;
}) {
  const settings = useInkStore((state) => state.workspaceSettings);
  const [draft, setDraft] = useState(expression);
  const [remote, setRemote] = useState<{ draft: string; settings: WorkspaceSettings; answer: MathNoteResult } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [failed, setFailed] = useState(false);
  const submitController = useRef<AbortController | null>(null);
  const canCompute = Boolean(draft.trim() && hasHandwrittenMathOperation(draft));
  const preferredFormat = settings.mathResultFormat;
  const local = useMemo(() => evaluateLocalHandwrittenMath(draft, preferredFormat), [draft, preferredFormat]);
  const needsBackend = canCompute && needsHandwrittenMathBackend(draft, local);
  const remoteAnswer = remote?.draft === draft && remote.settings === settings ? remote.answer : null;
  const preview = remoteAnswer ?? local;

  useEffect(() => {
    if (!needsBackend || submitting || failed) return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(() => {
      void evaluateHandwrittenMath(draft, { ...handwrittenMathOptions(settings), signal }).then((answer) => {
        if (!signal.aborted && answer) setRemote({ draft, settings, answer });
      });
    }, 220);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [draft, needsBackend, settings, submitting, failed]);

  useEffect(() => () => submitController.current?.abort(), []);

  async function compute(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canCompute || submitController.current) return;
    const answer = remoteAnswer ?? (needsBackend ? null : local);
    if (answer) {
      onResolve(answer);
      return;
    }

    const controller = new AbortController();
    submitController.current = controller;
    setSubmitting(true);
    setFailed(false);
    const { signal } = controller;
    try {
      const evaluated = await evaluateHandwrittenMath(draft, { ...handwrittenMathOptions(settings), signal });
      if (signal.aborted) return;
      if (evaluated) onResolve(evaluated);
      else setFailed(true);
    } finally {
      submitController.current = null;
      if (!signal.aborted) setSubmitting(false);
    }
  }

  return <form className="ink-math-editor" onSubmit={compute} aria-busy={submitting}>
    <input autoFocus aria-label="算式" placeholder={'输入算式或 LaTeX，如 \\int_0^5 x^2 dx'} value={draft}
      maxLength={512} disabled={submitting} onChange={(event) => {
        setDraft(event.target.value);
        setRemote(null);
        setFailed(false);
      }} />
    {preview && <output className="ink-math-draft-result" aria-live="polite">= {preview.resultText}</output>}
    {failed && <span className="ink-math-fallback-msg" role="status">无法计算此算式</span>}
    <button type="submit" className="ink-math-edit ink-math-compute lg-btn-prominent" disabled={!canCompute || submitting}>
      {submitting ? '计算中…' : '计算'}
    </button>
  </form>;
}
