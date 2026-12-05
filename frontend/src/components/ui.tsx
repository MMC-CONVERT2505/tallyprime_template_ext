import { useEffect, useRef, useState, type InputHTMLAttributes } from 'react';
import { ApiError, tallyJobsApi, type ExtractableType } from '../api';
import { IconCheck, IconCopy, IconEye, IconEyeOff } from './Icons';

export function Spinner() {
  return <span className="spinner" aria-hidden="true" />;
}

const POLL_INTERVAL_MS = 2000;

/**
 * Queues a Tally extraction via POST /tally/jobs instead of blocking on the
 * Tally call directly, then polls until it settles — so a slow LEDGERS/
 * VOUCHERS pull can't tie up the caller's own fetch() the way it used to
 * (the exact 180s+ hangs this project hit against a slow/stuck Tally).
 * Moved here from TallyDirectPanel.tsx on 2026-12-04 (same component, no
 * behavior change) so VoucherFunctionCard.tsx could reuse it without a
 * circular import between the two (TallyDirectPanel renders
 * VoucherFunctionCard, so VoucherFunctionCard can't import FROM
 * TallyDirectPanel) — this `ui` module is the natural shared home, already
 * holding every other small reusable piece (Spinner, saveBlob, ...) both
 * files need.
 *
 * `run`'s returned promise resolves with the actual result once the job
 * reaches SUCCESS (or rejects on FAILED/a create-call error) — added
 * 2026-11-10 so TallyDirectPanel's "run every function" bulk orchestrator
 * can `await` one function fully before starting the next (Tally serves one
 * request at a time, same reasoning as every batching/pacing decision
 * elsewhere in this project). Every per-card "Run" button already discards
 * this return value (`onClick={() => void x.run(...)}`), so resolving later
 * instead of immediately-on-queue is invisible to them.
 */
export function useTallyJob<T>(type: ExtractableType) {
  const [result, setResult] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  // Kept alongside `result` so a "Download Excel" button can re-request this
  // exact job's result as a spreadsheet (GET /tally/jobs/:id/excel) without
  // re-running the extraction — added 2026-11-11.
  const [jobId, setJobId] = useState<string | null>(null);
  const pollTimer = useRef<number | null>(null);
  // `disabled={busy}` alone doesn't close the double-click race (it only
  // blocks a second click once React has actually re-rendered the button,
  // and a fast double-click can fire twice before that repaint lands) — here
  // the stakes are real, since two concurrent LEDGERS/VOUCHERS jobs both
  // hitting Tally at once is exactly the kind of load that can wedge Tally's
  // single-threaded HTTP server, not just waste a request. A ref mutation is
  // synchronous and visible to the very next call, closing that window.
  const inFlight = useRef(false);

  useEffect(() => {
    return () => {
      if (pollTimer.current) window.clearInterval(pollTimer.current);
    };
  }, []);

  const run = (payload?: Record<string, unknown>): Promise<T> => {
    if (inFlight.current) return Promise.reject(new Error(`${type} is already running.`));
    inFlight.current = true;
    const finish = () => {
      inFlight.current = false;
      setBusy(false);
    };
    if (pollTimer.current) window.clearInterval(pollTimer.current);
    setBusy(true);
    setError(null);
    setResult(null);
    setStatus(null);
    setJobId(null);

    return new Promise<T>((resolve, reject) => {
      const fail = (message: string, err?: unknown) => {
        if (pollTimer.current) window.clearInterval(pollTimer.current);
        setError(message);
        finish();
        reject(err instanceof Error ? err : new Error(message));
      };

      tallyJobsApi
        .create({ type, payload })
        .then(({ id }) => {
          setJobId(id);
          setStatus('PENDING');

          const poll = async () => {
            try {
              const job = await tallyJobsApi.status(id);
              setStatus(job.status);
              if (job.status === 'SUCCESS') {
                if (pollTimer.current) window.clearInterval(pollTimer.current);
                const value = (await tallyJobsApi.result(id)) as T;
                setResult(value);
                finish();
                resolve(value);
              } else if (job.status === 'FAILED') {
                fail(job.error ?? 'Extraction failed.');
              }
            } catch (err) {
              fail(err instanceof ApiError ? err.message : String(err), err);
            }
          };

          void poll();
          pollTimer.current = window.setInterval(() => void poll(), POLL_INTERVAL_MS);
        })
        .catch((err) => fail(err instanceof ApiError ? err.message : String(err), err));
    });
  };

  return { result, error, busy, status, jobId, run };
}

export function RunButton({ busy, status, onClick }: { busy: boolean; status?: string | null; onClick: () => void }) {
  return (
    <button onClick={onClick} disabled={busy} type="button">
      {busy && <Spinner />}
      {busy ? (status && status !== 'PENDING' ? `${status}…` : 'Queued…') : 'Run'}
    </button>
  );
}

export function PasswordInput(props: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  const [visible, setVisible] = useState(false);

  return (
    <div className="password-field">
      <input {...props} type={visible ? 'text' : 'password'} />
      <button
        type="button"
        className="password-toggle"
        onClick={() => setVisible((v) => !v)}
        tabIndex={-1}
        title={visible ? 'Hide password' : 'Show password'}
        aria-label={visible ? 'Hide password' : 'Show password'}
      >
        {visible ? <IconEyeOff /> : <IconEye />}
      </button>
    </div>
  );
}

export function CopyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard API can be unavailable (insecure context, permissions) — fail quietly, the value is still selectable/visible.
    }
  };

  return (
    <button type="button" className="copy-btn" onClick={() => void copy()} title="Copy to clipboard">
      {copied ? <IconCheck className="ok-color" /> : <IconCopy />}
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

export function EmptyState({ message }: { message: string }) {
  return (
    <div className="empty-state">
      <div className="empty-state-dot" />
      <span>{message}</span>
    </div>
  );
}

/** Fires a downloaded Blob as a file save — shared by every "Download
 *  Excel"/"Download .zip" button across the app (Extractions, Tally
 *  Direct, Full Sync, Bulk Export). */
export function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
