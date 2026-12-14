// Candidate detail with rounds, booking, reschedule and cancel (T3.3–T3.5, T3.7 — spec 03 §5.4).
import { useCallback, useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { useAuth } from '../../core/auth';
import { candidatesApi, type CandidateDetail, type RoundView } from './api';
import { SlotPicker } from './SlotPicker';
import { ErrorBox, formatDateTime, ID_TYPE_LABELS, Modal, StatusBadge } from './ui';

function CancelDialog({ round, onCampus, onClose, onDone }: { round: RoundView; onCampus: boolean; onClose: () => void; onDone: () => void }) {
  const { timezone } = useAuth();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const valid = reason.trim().length >= 3;
  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await candidatesApi.cancel(round.id, reason.trim());
      onDone();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={`Cancel round ${round.roundNumber}`} onClose={onClose}>
      <p>
        {formatDateTime(round.slot.start, timezone)} with {round.interviewer.name}. The slot will be freed and the candidate and interviewer emailed.
      </p>
      {onCampus ? <div className="m3-warn">Candidate is currently on campus.</div> : null}
      <label className="m3-field">
        <span>Reason (required)</span>
        <textarea value={reason} onChange={(e) => setReason(e.target.value)} minLength={3} maxLength={500} rows={3} />
      </label>
      <ErrorBox error={error} />
      <div className="m3-actions">
        <button type="button" className="m3-btn" onClick={onClose}>
          Keep round
        </button>
        <button type="button" className="m3-btn m3-btn--danger" disabled={!valid || busy} onClick={submit}>
          {busy ? 'Cancelling…' : 'Cancel round'}
        </button>
      </div>
    </Modal>
  );
}

function WithdrawDialog({ c, onClose, onDone }: { c: CandidateDetail; onClose: () => void; onDone: (c: CandidateDetail) => void }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const scheduled = c.rounds.filter((r) => r.status === 'SCHEDULED').length;
  async function submit() {
    setBusy(true);
    try {
      onDone(await candidatesApi.withdrawConsent(c.id, reason.trim()));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="Withdraw consent" onClose={onClose}>
      <p>
        The registered photo and ID document will be deleted now.
        {scheduled ? ` ${scheduled} scheduled round(s) will be cancelled and the candidate and interviewers emailed.` : ''} New rounds need a new
        photo, ID and consent.
      </p>
      <label className="m3-field">
        <span>Reason / how the request was received (required)</span>
        <textarea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} rows={3} />
      </label>
      <ErrorBox error={error} />
      <div className="m3-actions">
        <button type="button" className="m3-btn" onClick={onClose}>
          Back
        </button>
        <button type="button" className="m3-btn m3-btn--danger" disabled={reason.trim().length < 3 || busy} onClick={submit}>
          Withdraw consent and delete files
        </button>
      </div>
    </Modal>
  );
}

function FileThumb({ c, kind }: { c: CandidateDetail; kind: 'photo' | 'id-document' }) {
  const info = kind === 'photo' ? c.files.photo : c.files.idDocument;
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const isImage = info.contentType?.startsWith('image/');
  useEffect(() => {
    setUrl(null);
    if (!info.present || !isImage) return;
    let live = true;
    candidatesApi
      .fileUrl(c.id, kind)
      .then((r) => live && setUrl(r.url))
      .catch((e) => live && setError(e));
    return () => {
      live = false;
    };
  }, [c.id, c.version, kind, info.present, isImage]);
  const open = async () => {
    try {
      const r = await candidatesApi.fileUrl(c.id, kind);
      window.open(r.url, '_blank', 'noopener');
    } catch (e) {
      setError(e);
    }
  };
  const label = kind === 'photo' ? 'Photo' : 'ID document';
  if (!info.present) return <div className="m3-thumb m3-thumb--missing">{info.purgedAt ? `${label} deleted` : `No ${label.toLowerCase()}`}</div>;
  return (
    <button type="button" className="m3-thumb" onClick={open} title={`Open ${label.toLowerCase()} (link expires in a few minutes)`}>
      {url ? <img src={url} alt={label} /> : <span>{isImage ? 'Loading…' : `📄 ${label} (PDF)`}</span>}
      {error ? <ErrorBox error={error} /> : null}
    </button>
  );
}

export function CandidateDetailPage() {
  const { id = '' } = useParams();
  const [params, setParams] = useSearchParams();
  const { timezone } = useAuth();
  const [c, setC] = useState<CandidateDetail | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [picker, setPicker] = useState<{ mode: 'book' | 'reschedule'; round?: RoundView; preselect?: string | null } | null>(null);
  const [cancelling, setCancelling] = useState<RoundView | null>(null);
  const [withdrawing, setWithdrawing] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);

  const reload = useCallback(() => candidatesApi.get(id).then(setC).catch(setError), [id]);
  useEffect(() => {
    void reload();
  }, [reload]);

  // Coming from M2's "Book candidate" (or the list with ?bookSlot=): open the picker with the slot pre-selected.
  useEffect(() => {
    const slot = params.get('bookSlot');
    if (slot && c) {
      setPicker({ mode: 'book', preselect: slot });
      params.delete('bookSlot');
      setParams(params, { replace: true });
    }
  }, [c, params, setParams]);

  if (!c) return <div className="m3-page">{error ? <ErrorBox error={error} /> : 'Loading…'}</div>;

  const live = c.rounds.filter((r) => r.status !== 'CANCELLED');
  const nextRoundNumber = Math.max(0, ...live.map((r) => r.roundNumber)) + 1;
  const filesMissing = !c.files.photo.present || !c.files.idDocument.present;
  const failed = c.rounds.some((r) => r.status === 'COMPLETED' && r.result === 'FAIL');
  const onCampus = c.stateView.onCampus;
  const bookBlocked = filesMissing ? 'Upload a photo and ID (with consent) before booking.' : failed ? 'The candidate failed a round.' : null;

  return (
    <div className="m3-page">
      <div className="m3-page-head">
        <div>
          <Link to="/candidates">← Candidates</Link>
          <h1>
            {c.name} <StatusBadge status={c.status} />
          </h1>
          <div className="m3-muted">
            {c.position} · {c.email} · {c.phone}
          </div>
        </div>
        <div className="m3-actions">
          <Link to={`/candidates/${c.id}/edit`} className="m3-btn">
            Edit
          </Link>
        </div>
      </div>
      {flash ? (
        <div className="m3-info" role="status">
          {flash}
        </div>
      ) : null}
      {onCampus ? <div className="m3-warn">Candidate is currently on campus (checked in {formatDateTime(c.stateView.checkedInAt, timezone)}).</div> : null}
      {c.filesPurgedAt && filesMissing ? (
        <div className="m3-warn">
          Photo and ID were deleted on {formatDateTime(c.filesPurgedAt, timezone)}
          {c.consentWithdrawn ? ' after consent was withdrawn' : ' under the retention policy'}. Upload new ones before booking.{' '}
          <Link to={`/candidates/${c.id}/edit`}>Upload</Link>
        </div>
      ) : null}

      <section className="m3-card">
        <div className="m3-section-head">
          <h2>Rounds</h2>
          <button type="button" className="m3-btn m3-btn--primary" disabled={!!bookBlocked} title={bookBlocked ?? undefined} onClick={() => setPicker({ mode: 'book' })}>
            Book round
          </button>
        </div>
        {bookBlocked ? <div className="m3-muted">{bookBlocked}</div> : null}
        <table className="m3-table">
          <thead>
            <tr>
              <th>#</th>
              <th>Date and time</th>
              <th>Interviewer</th>
              <th>Status</th>
              <th>Result</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {c.rounds.map((r) => (
              <tr key={r.id} className={r.status === 'CANCELLED' ? 'm3-row--muted' : undefined}>
                <td>{r.roundNumber}</td>
                <td>
                  {formatDateTime(r.slot.start, timezone)}
                  {r.rescheduleCount ? <div className="m3-muted">Rescheduled ×{r.rescheduleCount}</div> : null}
                </td>
                <td>{r.interviewer.name}</td>
                <td>
                  {r.status}
                  {r.cancelReason ? <div className="m3-muted">{r.cancelReason}</div> : null}
                </td>
                <td>{r.result ?? '—'}</td>
                <td className="m3-actions">
                  {r.status === 'SCHEDULED' ? (
                    <>
                      <button type="button" className="m3-btn" onClick={() => setPicker({ mode: 'reschedule', round: r })}>
                        Reschedule
                      </button>
                      <button type="button" className="m3-btn m3-btn--danger" onClick={() => setCancelling(r)}>
                        Cancel
                      </button>
                    </>
                  ) : null}
                </td>
              </tr>
            ))}
            {c.rounds.length === 0 ? (
              <tr>
                <td colSpan={6} className="m3-empty">
                  No rounds yet.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </section>

      <section className="m3-card">
        <h2>Identity</h2>
        <div className="m3-row">
          <FileThumb c={c} kind="photo" />
          <FileThumb c={c} kind="id-document" />
          <div>
            <div>
              <strong>ID type:</strong> {ID_TYPE_LABELS[c.idDocumentType] ?? c.idDocumentType}
              {c.idDocumentTypeOther ? ` (${c.idDocumentTypeOther})` : ''}
            </div>
            {!c.consentWithdrawn && !onCampus ? (
              <button type="button" className="m3-btn m3-btn--ghost" onClick={() => setWithdrawing(true)}>
                Withdraw consent…
              </button>
            ) : null}
          </div>
        </div>
        <h3>Consent history</h3>
        <table className="m3-table">
          <thead>
            <tr>
              <th>Version</th>
              <th>Scope</th>
              <th>Method</th>
              <th>Recorded by</th>
              <th>When</th>
            </tr>
          </thead>
          <tbody>
            {c.consents.map((k) => (
              <tr key={k.id}>
                <td>{k.version}</td>
                <td>{k.scope.replace(/_/g, ' ').toLowerCase()}</td>
                <td>
                  {k.method.toLowerCase()}
                  {k.note ? <div className="m3-muted">{k.note}</div> : null}
                </td>
                <td>{k.recordedBy ?? '—'}</td>
                <td>
                  {formatDateTime(k.recordedAt, timezone)}
                  {k.withdrawnAt ? <div className="m3-muted">Withdrawn {formatDateTime(k.withdrawnAt, timezone)}</div> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="m3-card">
        <h2>Gate and campus</h2>
        {c.verifications.length === 0 && !c.campusVisit ? <div className="m3-muted">No gate activity yet.</div> : null}
        {c.verifications.length ? (
          <ul className="m3-list">
            {c.verifications.map((v) => (
              <li key={v.id}>
                <strong className={v.decision === 'REJECTED' ? 'm3-text-danger' : undefined}>{v.decision}</strong> · {formatDateTime(v.decidedAt, timezone)}
                {v.guardName ? ` · ${v.guardName}` : ''}
                {v.reasonCode ? ` · ${v.reasonCode.replace(/_/g, ' ').toLowerCase()}` : ''}
                {v.reason ? ` — ${v.reason}` : ''}
              </li>
            ))}
          </ul>
        ) : null}
        {c.campusVisit ? (
          <div>
            Checked in {formatDateTime(c.campusVisit.checkedInAt, timezone)}
            {c.campusVisit.checkedOutAt ? ` · checked out ${formatDateTime(c.campusVisit.checkedOutAt, timezone)}` : ' · still on campus'}
          </div>
        ) : null}
      </section>

      {picker ? (
        <SlotPicker
          candidateId={c.id}
          mode={picker.mode}
          round={picker.round}
          nextRoundNumber={nextRoundNumber}
          preselectSlotId={picker.preselect}
          onClose={() => setPicker(null)}
          onDone={(r) => {
            setPicker(null);
            setFlash(picker.mode === 'book' ? `Round ${r.roundNumber} booked.` : `Round ${r.roundNumber} rescheduled.`);
            void reload();
          }}
        />
      ) : null}
      {cancelling ? (
        <CancelDialog
          round={cancelling}
          onCampus={onCampus}
          onClose={() => setCancelling(null)}
          onDone={() => {
            setFlash(`Round ${cancelling.roundNumber} cancelled.`);
            setCancelling(null);
            void reload();
          }}
        />
      ) : null}
      {withdrawing ? (
        <WithdrawDialog
          c={c}
          onClose={() => setWithdrawing(false)}
          onDone={(d) => {
            setWithdrawing(false);
            setC(d);
            setFlash('Consent withdrawn. Files deleted.');
          }}
        />
      ) : null}
    </div>
  );
}
