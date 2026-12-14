// T5.2–T5.4 — Verify screen: registered (HR) vs captured (gate) side by side; approve / reject (spec 05 §5.3).
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { REJECTION_REASON_CODES, type RejectionReasonCode, type VerificationDecision } from '../../../../shared/enums';
import { ApiClientError, errorMessage } from '../../core/api';
import { useAuth } from '../../core/auth';
import { BLOCKER_TEXT, ID_TYPE_LABELS, REASON_LABELS, securityApi, type FileRef, type VerifyContext } from './api';
import { CameraCapture } from './CameraCapture';
import { ImageViewer, Sheet, StatePill } from './components';
import { refreshCounts } from './hooks';
import { hhmm } from './time';

interface Capture {
  blob: Blob;
  url: string;
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

const CONFLICT_TEXT: Record<string, string> = {
  ALREADY_CHECKED_IN: 'The candidate is already checked in (maybe by another guard).',
  NOT_SCHEDULED_TODAY: 'The candidate no longer has a round today. Contact HR.',
  REGISTERED_FILES_MISSING: 'The registered photo or ID is no longer available. Ask HR to re-upload.',
  INTERVIEW_ALREADY_COMPLETE: "All of today's rounds are already done.",
  PRIOR_REJECTION_NOT_ACKNOWLEDGED: 'The candidate was rejected earlier today. Review the rejection and confirm.',
};

export function VerifyPage() {
  const { candidateId = '' } = useParams();
  const navigate = useNavigate();
  const auth = useAuth();
  const tz = auth.timezone;
  const [ctx, setCtx] = useState<VerifyContext | null>(null);
  const [loadError, setLoadError] = useState<{ status: number; message: string } | null>(null);
  const [live, setLive] = useState<Capture | null>(null);
  const [idCap, setIdCap] = useState<Capture | null>(null);
  const [viewer, setViewer] = useState<Array<{ url: string | null; label: string; isPdf?: boolean }> | null>(null);
  const [dialog, setDialog] = useState<'approve' | 'reject' | 'discard' | null>(null);
  const [ack, setAck] = useState(false);
  const [reasonCode, setReasonCode] = useState<RejectionReasonCode | null>(null);
  const [reasonText, setReasonText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [linkExpired, setLinkExpired] = useState(false);
  const keyRef = useRef<{ key: string; decision: VerificationDecision } | null>(null);
  const retriedRef = useRef(false);
  const capturesRef = useRef<Capture[]>([]);

  const load = useCallback(
    async (quiet = false) => {
      try {
        const c = await securityApi.verifyContext(candidateId);
        setCtx(c);
        setLoadError(null);
        if (!quiet) setLinkExpired(false);
      } catch (err) {
        if (!quiet) setLoadError({ status: err instanceof ApiClientError ? err.status : 0, message: errorMessage(err) });
      }
    },
    [candidateId],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Free captures from memory on unmount; warn before closing the tab with unsent captures.
  useEffect(() => {
    capturesRef.current = [live, idCap].filter((c): c is Capture => !!c);
  }, [live, idCap]);
  useEffect(
    () => () => {
      capturesRef.current.forEach((c) => URL.revokeObjectURL(c.url));
      capturesRef.current = [];
    },
    [],
  );
  const hasCaptures = !!live || !!idCap;
  useEffect(() => {
    if (!hasCaptures) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [hasCaptures]);

  const setCapture = (which: 'live' | 'id', blob: Blob) => {
    const next = { blob, url: URL.createObjectURL(blob) };
    const setter = which === 'live' ? setLive : setIdCap;
    setter((prev) => {
      if (prev) URL.revokeObjectURL(prev.url);
      return next;
    });
    keyRef.current = null; // new content → new request
    setSubmitError(null);
  };

  const clearCaptures = () => {
    setLive((p) => (p && URL.revokeObjectURL(p.url), null));
    setIdCap((p) => (p && URL.revokeObjectURL(p.url), null));
  };

  const onRegisteredImgError = () => {
    if (!retriedRef.current) {
      retriedRef.current = true;
      void load(true);
    } else setLinkExpired(true);
  };

  const goBack = () => {
    if (hasCaptures) setDialog('discard');
    else navigate('/security');
  };

  const submit = async (decision: VerificationDecision) => {
    if (!ctx || !live) return;
    if (!keyRef.current || keyRef.current.decision !== decision) keyRef.current = { key: newIdempotencyKey(), decision };
    setSubmitting(true);
    setSubmitError(null);
    try {
      const r = await securityApi.submit(ctx.candidate.id, keyRef.current.key, {
        decision,
        livePhoto: live.blob,
        idPhoto: idCap?.blob ?? null,
        reasonCode: decision === 'REJECTED' ? (reasonCode ?? undefined) : undefined,
        reason: decision === 'REJECTED' && reasonText.trim() ? reasonText.trim() : undefined,
        acknowledgePriorRejection: decision === 'APPROVED' && ctx.verificationsToday.some((v) => v.decision === 'REJECTED') ? ack : undefined,
      });
      keyRef.current = null;
      clearCaptures();
      void refreshCounts().catch(() => undefined);
      const toast = decision === 'APPROVED' ? `${ctx.candidate.name} checked in at ${hhmm(r.campusVisit?.checkInAt ?? r.verification.at, tz)}` : `${ctx.candidate.name} rejected, HR notified`;
      navigate('/security', { state: { toast } });
    } catch (err) {
      if (err instanceof ApiClientError && err.status > 0) {
        if (err.status === 409) {
          keyRef.current = null;
          setDialog(null);
          await load(true);
          setSubmitError(CONFLICT_TEXT[err.code] ?? err.message);
        } else if (err.status === 413 || err.status === 415 || err.status === 400) {
          keyRef.current = null;
          setSubmitError(err.message || 'The request was rejected. Check the photos and try again.');
        } else {
          setSubmitError(`Couldn't submit (${err.message}). Retry.`);
        }
      } else {
        // Network error: keep captures and the same Idempotency-Key for the retry.
        setSubmitError("Couldn't submit. Check the connection and retry.");
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (loadError) {
    return (
      <div className="sec-page">
        <button type="button" className="sec-btn" onClick={() => navigate('/security')}>
          ‹ Back to Today
        </button>
        <div className="sec-banner sec-banner-red" role="alert">
          {loadError.status === 404 ? 'This candidate is not scheduled today. Contact HR.' : loadError.message}
        </div>
        {loadError.status !== 404 && (
          <button type="button" className="sec-btn" onClick={() => void load()}>
            Retry
          </button>
        )}
      </div>
    );
  }
  if (!ctx) return <div className="sec-page sec-hint">Loading…</div>;

  const priorRejection = ctx.verificationsToday.find((v) => v.decision === 'REJECTED') ?? null;
  const { eligibility, registered } = ctx;
  const idTypeLabel = registered.idDocument.type === 'OTHER' && registered.idDocument.typeOther ? registered.idDocument.typeOther : ID_TYPE_LABELS[registered.idDocument.type];
  const canApproveNow = eligibility.canApprove && !!live && !!idCap && !submitting;
  const noIdReject = reasonCode === 'NO_ID_PRESENTED';
  const reasonOk = !!reasonCode && (reasonCode !== 'OTHER' ? reasonText.trim().length === 0 || reasonText.trim().length >= 5 : reasonText.trim().length >= 5) && reasonText.trim().length <= 500;
  const canConfirmReject = reasonOk && !!live && (noIdReject || !!idCap) && !submitting;

  const regImg = (ref: FileRef, label: string) => {
    if (!ref.url) {
      return (
        <div className="sec-img-placeholder sec-img-missing">
          {ref.purged ? `${label} removed under the retention policy${ref.purgedAt ? ` (${ref.purgedAt.slice(0, 10)})` : ''}` : `${label} unavailable`}
        </div>
      );
    }
    if (linkExpired) {
      return (
        <button type="button" className="sec-img-placeholder sec-img-btn" onClick={() => { retriedRef.current = false; void load(); }}>
          Image link expired, tap to reload
        </button>
      );
    }
    if (ref.mimeType === 'application/pdf') {
      return (
        <div className="sec-pdf">
          <object data={ref.url} type="application/pdf" className="sec-pdf-frame" aria-label={label}>
            <span className="sec-hint">PDF document</span>
          </object>
          <a href={ref.url} target="_blank" rel="noreferrer" className="sec-btn sec-btn-small">
            Open document
          </a>
        </div>
      );
    }
    return (
      <button type="button" className="sec-img-btn" onClick={() => setViewer([{ url: ref.url, label }])} aria-label={`View ${label} full screen`}>
        <img src={ref.url} alt={label} className="sec-img" onError={onRegisteredImgError} />
      </button>
    );
  };

  return (
    <div className="sec-page sec-verify">
      <header className="sec-verify-head">
        <button type="button" className="sec-icon-btn" onClick={goBack} aria-label="Back to Today">
          ‹
        </button>
        <div>
          <h1 className="sec-title">
            {ctx.candidate.name} <span className="sec-muted">· {ctx.candidate.position}</span>
          </h1>
          <p className="sec-muted">
            {ctx.candidate.phoneMasked} · <StatePill state={ctx.candidate.derivedState} />
          </p>
        </div>
      </header>
      <p className="sec-rounds">
        Today:{' '}
        {ctx.roundsToday.length === 0
          ? 'no active rounds'
          : ctx.roundsToday.map((r) => `R${r.roundNumber} ${hhmm(r.start, tz)} ${r.interviewerName}${r.status !== 'SCHEDULED' ? ` (${r.status.toLowerCase().replace('_', '-')})` : ''}`).join(' · ')}
      </p>
      {priorRejection && (
        <div className="sec-banner sec-banner-amber" role="status">
          ⚠ Rejected today {hhmm(priorRejection.at, tz)} ({priorRejection.reasonCode ? REASON_LABELS[priorRejection.reasonCode] : 'no reason'}
          {priorRejection.guardName ? `, by ${priorRejection.guardName}` : ''}){priorRejection.reason ? ` — “${priorRejection.reason}”` : ''}
        </div>
      )}

      <div className="sec-compare-grid">
        <div className="sec-col-head">Registered by HR</div>
        <div className="sec-col-head">Captured at gate</div>

        <div className="sec-row-head">Photo</div>
        <div className="sec-cell">{regImg(registered.photo, 'Registered photo')}</div>
        <div className="sec-cell">
          <CameraCapture kind="live" label="Live photo" previewUrl={live?.url ?? null} onCapture={(b) => setCapture('live', b)} onOpenPreview={() => live && setViewer([{ url: live.url, label: 'Live photo' }])} />
        </div>

        <div className="sec-row-head">ID — {idTypeLabel} (as registered)</div>
        <div className="sec-cell">{regImg(registered.idDocument, `Registered ID (${idTypeLabel})`)}</div>
        <div className="sec-cell">
          <CameraCapture kind="id" label="ID at gate" previewUrl={idCap?.url ?? null} onCapture={(b) => setCapture('id', b)} onOpenPreview={() => idCap && setViewer([{ url: idCap.url, label: 'ID at gate' }])} />
        </div>
      </div>

      {(live || idCap) && (
        <div className="sec-row sec-wrap">
          <button
            type="button"
            className="sec-btn"
            onClick={() =>
              setViewer([
                { url: registered.photo.url, label: 'Registered photo' },
                { url: live?.url ?? null, label: 'Live photo' },
              ])
            }
          >
            Compare photos
          </button>
          <button
            type="button"
            className="sec-btn"
            onClick={() =>
              setViewer([
                { url: registered.idDocument.url, label: 'Registered ID', isPdf: registered.idDocument.mimeType === 'application/pdf' },
                { url: idCap?.url ?? null, label: 'ID at gate' },
              ])
            }
          >
            Compare IDs
          </button>
        </div>
      )}

      {ctx.verificationsToday.length > 0 && (
        <details className="sec-history">
          <summary>Earlier decisions today ({ctx.verificationsToday.length})</summary>
          <ul>
            {ctx.verificationsToday.map((v) => (
              <li key={v.id}>
                {hhmm(v.at, tz)} — {v.decision === 'APPROVED' ? 'Approved' : `Rejected (${v.reasonCode ? REASON_LABELS[v.reasonCode] : ''})`}
                {v.guardName ? ` by ${v.guardName}` : ''}
                {v.reason ? ` — “${v.reason}”` : ''}
              </li>
            ))}
          </ul>
        </details>
      )}

      <div className="sec-actionbar">
        {eligibility.blockers.map((b) => (
          <div key={b} className="sec-banner sec-banner-red" role="alert">
            {BLOCKER_TEXT[b]}
          </div>
        ))}
        {submitError && (
          <div className="sec-banner sec-banner-red" role="alert">
            {submitError}
          </div>
        )}
        <div className="sec-row">
          <button type="button" className="sec-btn sec-btn-danger sec-btn-grow" disabled={!eligibility.canReject || submitting} onClick={() => setDialog('reject')}>
            Reject
          </button>
          <button
            type="button"
            className="sec-btn sec-btn-success sec-btn-grow"
            disabled={!canApproveNow}
            onClick={() => {
              setAck(false);
              setDialog('approve');
            }}
          >
            Approve ✓
          </button>
        </div>
        {eligibility.canApprove && (!live || !idCap) && <p className="sec-hint">Take the live photo and the ID photo to approve.</p>}
      </div>

      {dialog === 'approve' && (
        <Sheet title={`Approve ${ctx.candidate.name} and check in now?`} onClose={() => setDialog(null)}>
          {priorRejection && (
            <label className="sec-check">
              <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
              <span>
                I have reviewed the earlier rejection ({priorRejection.reasonCode ? REASON_LABELS[priorRejection.reasonCode] : 'rejected'}, {hhmm(priorRejection.at, tz)})
              </span>
            </label>
          )}
          <div className="sec-row">
            <button type="button" className="sec-btn sec-btn-grow" onClick={() => setDialog(null)}>
              Cancel
            </button>
            <button type="button" className="sec-btn sec-btn-success sec-btn-grow" disabled={submitting || (!!priorRejection && !ack)} onClick={() => void submit('APPROVED')}>
              {submitting ? 'Checking in…' : 'Approve & check in'}
            </button>
          </div>
          {submitError && <p className="sec-error-text">{submitError}</p>}
        </Sheet>
      )}

      {dialog === 'reject' && (
        <Sheet title={`Reject ${ctx.candidate.name}?`} onClose={() => setDialog(null)}>
          <fieldset className="sec-radios">
            <legend>Reason</legend>
            {REJECTION_REASON_CODES.map((code) => (
              <label key={code} className="sec-radio">
                <input type="radio" name="reasonCode" value={code} checked={reasonCode === code} onChange={() => setReasonCode(code)} />
                <span>{REASON_LABELS[code]}</span>
              </label>
            ))}
          </fieldset>
          <label className="sec-field">
            <span>Details {reasonCode === 'OTHER' ? '(required)' : '(optional)'}</span>
            <textarea value={reasonText} maxLength={500} rows={3} onChange={(e) => setReasonText(e.target.value)} placeholder="5–500 characters" />
          </label>
          {!live && <p className="sec-error-text">Take the live photo first — it is sent with the rejection.</p>}
          {live && !idCap && !noIdReject && <p className="sec-error-text">Take the ID photo, or choose “No ID presented”.</p>}
          <p className="sec-hint">HR will be notified. The captured photos are kept with the rejection.</p>
          <div className="sec-row">
            <button type="button" className="sec-btn sec-btn-grow" onClick={() => setDialog(null)}>
              Cancel
            </button>
            <button type="button" className="sec-btn sec-btn-danger sec-btn-grow" disabled={!canConfirmReject} onClick={() => void submit('REJECTED')}>
              {submitting ? 'Rejecting…' : 'Confirm reject'}
            </button>
          </div>
          {submitError && <p className="sec-error-text">{submitError}</p>}
        </Sheet>
      )}

      {dialog === 'discard' && (
        <Sheet title="Discard captured photos?" onClose={() => setDialog(null)}>
          <p>The photos you took have not been submitted.</p>
          <div className="sec-row">
            <button type="button" className="sec-btn sec-btn-grow" onClick={() => setDialog(null)}>
              Keep
            </button>
            <button
              type="button"
              className="sec-btn sec-btn-danger sec-btn-grow"
              onClick={() => {
                clearCaptures();
                navigate('/security');
              }}
            >
              Discard
            </button>
          </div>
        </Sheet>
      )}

      {viewer && <ImageViewer images={viewer} onClose={() => setViewer(null)} />}
    </div>
  );
}
