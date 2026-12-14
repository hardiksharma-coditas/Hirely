// Create / edit candidate (T3.1, T3.2 — spec 03 §5.2, §5.3).
import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ID_DOCUMENT_TYPES } from '../../../../shared/enums';
import { ApiClientError } from '../../core/api';
import { useAuth } from '../../core/auth';
import { candidatesApi, type CandidateDetail } from './api';
import {
  ConsentPanel,
  consentPayload,
  consentReady,
  emptyConsent,
  ErrorBox,
  FilePicker,
  formatDateTime,
  ID_TYPE_LABELS,
  useConsentText,
  type ConsentState,
} from './ui';

interface Profile {
  name: string;
  email: string;
  phone: string;
  position: string;
  idDocumentType: string;
  idDocumentTypeOther: string;
}

const emptyProfile: Profile = { name: '', email: '', phone: '', position: '', idDocumentType: '', idDocumentTypeOther: '' };

function ProfileFields({ value, onChange, lockIdType }: { value: Profile; onChange: (p: Profile) => void; lockIdType?: boolean }) {
  const set = (k: keyof Profile) => (e: { target: { value: string } }) => onChange({ ...value, [k]: e.target.value });
  return (
    <div className="m3-grid">
      <label className="m3-field">
        <span>Full name</span>
        <input value={value.name} onChange={set('name')} required minLength={2} maxLength={100} />
      </label>
      <label className="m3-field">
        <span>Email</span>
        <input type="email" value={value.email} onChange={set('email')} required maxLength={254} />
      </label>
      <label className="m3-field">
        <span>Phone</span>
        <input type="tel" value={value.phone} onChange={set('phone')} required placeholder="+91 98765 43210" />
      </label>
      <label className="m3-field">
        <span>Position</span>
        <input value={value.position} onChange={set('position')} required maxLength={100} />
      </label>
      <label className="m3-field">
        <span>ID document type</span>
        <select value={value.idDocumentType} onChange={set('idDocumentType')} required disabled={lockIdType}>
          <option value="">Select…</option>
          {ID_DOCUMENT_TYPES.map((t) => (
            <option key={t} value={t}>
              {ID_TYPE_LABELS[t]}
            </option>
          ))}
        </select>
      </label>
      {value.idDocumentType === 'OTHER' ? (
        <label className="m3-field">
          <span>Describe the ID type</span>
          <input value={value.idDocumentTypeOther} onChange={set('idDocumentTypeOther')} required maxLength={50} />
        </label>
      ) : null}
    </div>
  );
}

function appendProfile(fd: FormData, p: Profile) {
  fd.append('name', p.name.trim());
  fd.append('email', p.email.trim());
  fd.append('phone', p.phone.trim());
  fd.append('position', p.position.trim());
  fd.append('idDocumentType', p.idDocumentType);
  if (p.idDocumentType === 'OTHER') fd.append('idDocumentTypeOther', p.idDocumentTypeOther.trim());
}

// ───────── create ─────────

export function CandidateCreatePage() {
  const navigate = useNavigate();
  const [profile, setProfile] = useState<Profile>(emptyProfile);
  const [consent, setConsent] = useState<ConsentState>(emptyConsent);
  const [reload, setReload] = useState(0);
  const { text, error: textError } = useConsentText(profile.idDocumentType, reload);
  const [photo, setPhoto] = useState<File | null>(null);
  const [idDoc, setIdDoc] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [duplicates, setDuplicates] = useState<string[] | null>(null);
  const [confirmDuplicate, setConfirmDuplicate] = useState(false);

  const ready = consentReady(consent, profile.idDocumentType) && !!text;
  const canSave = ready && !!photo && !!idDoc && !busy && (!duplicates || confirmDuplicate);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!canSave || !text) return;
    setBusy(true);
    setError(null);
    try {
      const fd = new FormData();
      appendProfile(fd, profile);
      fd.append('consent', JSON.stringify(consentPayload(consent, text.version)));
      if (confirmDuplicate) fd.append('confirmDuplicate', 'true');
      fd.append('photo', photo!);
      fd.append('idDocument', idDoc!);
      const created = await candidatesApi.create(fd);
      navigate(`/candidates/${created.id}`);
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'POSSIBLE_DUPLICATE') {
        setDuplicates(((err.details as { candidateIds?: string[] })?.candidateIds) ?? []);
      } else if (err instanceof ApiClientError && err.code === 'CONSENT_VERSION_STALE') {
        setConsent(emptyConsent);
        setReload((n) => n + 1);
        setError(new Error('The consent text has changed. Please read the new text to the candidate and record consent again.'));
      } else setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="m3-page">
      <div className="m3-page-head">
        <h1>New candidate</h1>
        <Link to="/candidates">Back to candidates</Link>
      </div>
      <form onSubmit={submit} className="m3-card" noValidate={false}>
        <h2>Details</h2>
        <ProfileFields value={profile} onChange={setProfile} />
        <h2>Photo and identity document</h2>
        <ErrorBox error={textError} />
        <ConsentPanel text={text} value={consent} onChange={setConsent} idType={profile.idDocumentType} />
        <div className="m3-row">
          <FilePicker kind="photo" label="Photo" file={photo} onChange={setPhoto} disabled={!ready} />
          <FilePicker kind="idDocument" label="ID document" file={idDoc} onChange={setIdDoc} disabled={!ready} />
        </div>
        {duplicates ? (
          <div className="m3-warn">
            A candidate with the same email or phone already exists:{' '}
            {duplicates.map((id) => (
              <Link key={id} to={`/candidates/${id}`} target="_blank" className="m3-dup">
                view
              </Link>
            ))}
            <label className="m3-check">
              <input type="checkbox" checked={confirmDuplicate} onChange={(e) => setConfirmDuplicate(e.target.checked)} />
              <span>This is a different person (or a new application) — create anyway</span>
            </label>
          </div>
        ) : null}
        <ErrorBox error={error} />
        <div className="m3-actions">
          <button type="submit" className="m3-btn m3-btn--primary" disabled={!canSave}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </div>
  );
}

// ───────── edit ─────────

function useSignedUrl(candidateId: string, kind: 'photo' | 'id-document', present: boolean, bump: number) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!present) return setUrl(null);
    let live = true;
    candidatesApi
      .fileUrl(candidateId, kind)
      .then((r) => live && setUrl(r.contentType.startsWith('image/') ? r.url : null))
      .catch(() => live && setUrl(null));
    return () => {
      live = false;
    };
  }, [candidateId, kind, present, bump]);
  return url;
}

function ReplaceFile({ c, kind, onDone }: { c: CandidateDetail; kind: 'photo' | 'idDocument'; onDone: (c: CandidateDetail) => void }) {
  const [open, setOpen] = useState(false);
  const [idType, setIdType] = useState<string>(c.idDocumentType);
  const [idTypeOther, setIdTypeOther] = useState<string>(c.idDocumentTypeOther ?? '');
  const [consent, setConsent] = useState<ConsentState>(emptyConsent);
  const [reload, setReload] = useState(0);
  const { text } = useConsentText(idType, reload);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const ready = consentReady(consent, idType) && !!text;
  const onCampus = c.stateView.onCampus;

  if (!open) {
    return (
      <button type="button" className="m3-btn" onClick={() => setOpen(true)} disabled={onCampus} title={onCampus ? 'Candidate is on campus' : undefined}>
        Replace {kind === 'photo' ? 'photo' : 'ID document'}
      </button>
    );
  }

  async function upload() {
    if (!file || !text) return;
    setBusy(true);
    setError(null);
    try {
      const fd = new FormData();
      fd.append('consent', JSON.stringify(consentPayload(consent, text.version)));
      fd.append('version', String(c.version));
      if (kind === 'photo') {
        fd.append('photo', file);
        onDone(await candidatesApi.replacePhoto(c.id, fd));
      } else {
        fd.append('idDocumentType', idType);
        if (idType === 'OTHER') fd.append('idDocumentTypeOther', idTypeOther);
        fd.append('idDocument', file);
        onDone(await candidatesApi.replaceIdDocument(c.id, fd));
      }
      setOpen(false);
      setFile(null);
      setConsent(emptyConsent);
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'CONSENT_VERSION_STALE') {
        setConsent(emptyConsent);
        setReload((n) => n + 1);
      }
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="m3-replace">
      {kind === 'idDocument' ? (
        <div className="m3-row">
          <label className="m3-field">
            <span>ID document type</span>
            <select value={idType} onChange={(e) => setIdType(e.target.value)}>
              {ID_DOCUMENT_TYPES.map((t) => (
                <option key={t} value={t}>
                  {ID_TYPE_LABELS[t]}
                </option>
              ))}
            </select>
          </label>
          {idType === 'OTHER' ? (
            <label className="m3-field">
              <span>Describe the ID type</span>
              <input value={idTypeOther} onChange={(e) => setIdTypeOther(e.target.value)} maxLength={50} />
            </label>
          ) : null}
        </div>
      ) : null}
      <ConsentPanel text={text} value={consent} onChange={setConsent} idType={idType} />
      <FilePicker kind={kind} label={kind === 'photo' ? 'New photo' : 'New ID document'} file={file} onChange={setFile} disabled={!ready} />
      <ErrorBox error={error} />
      <div className="m3-actions">
        <button type="button" className="m3-btn" onClick={() => setOpen(false)}>
          Cancel
        </button>
        <button type="button" className="m3-btn m3-btn--primary" disabled={!ready || !file || busy} onClick={upload}>
          {busy ? 'Uploading…' : 'Upload'}
        </button>
      </div>
    </div>
  );
}

export function CandidateEditPage() {
  const { id = '' } = useParams();
  const { timezone } = useAuth();
  const navigate = useNavigate();
  const [c, setC] = useState<CandidateDetail | null>(null);
  const [profile, setProfile] = useState<Profile>(emptyProfile);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [bump, setBump] = useState(0);
  const [confirmDuplicate, setConfirmDuplicate] = useState(false);
  const [dupWarning, setDupWarning] = useState(false);

  const load = (d: CandidateDetail) => {
    setC(d);
    setProfile({
      name: d.name,
      email: d.email,
      phone: d.phone,
      position: d.position,
      idDocumentType: d.idDocumentType,
      idDocumentTypeOther: d.idDocumentTypeOther ?? '',
    });
    setBump((n) => n + 1);
  };

  useEffect(() => {
    candidatesApi.get(id).then(load).catch(setError);
  }, [id]);

  const photoUrl = useSignedUrl(id, 'photo', !!c?.files.photo.present, bump);
  const idUrl = useSignedUrl(id, 'id-document', !!c?.files.idDocument.present, bump);

  if (!c) return <div className="m3-page">{error ? <ErrorBox error={error} /> : 'Loading…'}</div>;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!c) return;
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, unknown> = { version: c.version };
      if (profile.name !== c.name) body.name = profile.name.trim();
      if (profile.email !== c.email) body.email = profile.email.trim();
      if (profile.phone !== c.phone) body.phone = profile.phone.trim();
      if (profile.position !== c.position) body.position = profile.position.trim();
      if (profile.idDocumentType !== c.idDocumentType || profile.idDocumentTypeOther !== (c.idDocumentTypeOther ?? '')) {
        body.idDocumentType = profile.idDocumentType;
        if (profile.idDocumentType === 'OTHER') body.idDocumentTypeOther = profile.idDocumentTypeOther.trim();
      }
      if (confirmDuplicate) body.confirmDuplicate = true;
      await candidatesApi.update(c.id, body);
      navigate(`/candidates/${c.id}`);
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'POSSIBLE_DUPLICATE') setDupWarning(true);
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  const purged = c.filesPurgedAt && (!c.files.photo.present || !c.files.idDocument.present);

  return (
    <div className="m3-page">
      <div className="m3-page-head">
        <h1>Edit {c.name}</h1>
        <Link to={`/candidates/${c.id}`}>Back to candidate</Link>
      </div>
      <form onSubmit={save} className="m3-card">
        <h2>Details</h2>
        <ProfileFields value={profile} onChange={setProfile} />
        {dupWarning ? (
          <label className="m3-check m3-warn">
            <input type="checkbox" checked={confirmDuplicate} onChange={(e) => setConfirmDuplicate(e.target.checked)} />
            <span>Another candidate has this email or phone. Save anyway.</span>
          </label>
        ) : null}
        <ErrorBox error={error} />
        <div className="m3-actions">
          <button type="submit" className="m3-btn m3-btn--primary" disabled={busy}>
            {busy ? 'Saving…' : 'Save details'}
          </button>
        </div>
      </form>
      <section className="m3-card">
        <h2>Photo and identity document</h2>
        {purged ? (
          <div className="m3-warn">
            Photo and ID were deleted on {formatDateTime(c.filesPurgedAt, timezone)} under the retention policy. Upload new ones before booking.
          </div>
        ) : null}
        {c.stateView.onCampus ? <div className="m3-warn">The candidate is on campus: files cannot be replaced until they check out.</div> : null}
        <div className="m3-row">
          <div className="m3-file">
            <div className="m3-thumb">{photoUrl ? <img src={photoUrl} alt="Registered photo" /> : <span className="m3-muted">{c.files.photo.present ? 'Photo' : 'No photo'}</span>}</div>
            <ReplaceFile c={c} kind="photo" onDone={load} />
          </div>
          <div className="m3-file">
            <div className="m3-thumb">
              {idUrl ? <img src={idUrl} alt="ID document" /> : <span className="m3-muted">{c.files.idDocument.present ? `ID document (${c.files.idDocument.contentType === 'application/pdf' ? 'PDF' : 'image'})` : 'No ID document'}</span>}
            </div>
            <ReplaceFile c={c} kind="idDocument" onDone={load} />
          </div>
        </div>
      </section>
    </div>
  );
}
