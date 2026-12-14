// Side-by-side review of a gate rejection: live photo + gate ID next to the registered photo + ID.
// Purged images show a grey placeholder; an expired link is refreshed once (spec 07 §4.3).
import { useCallback, useEffect, useState } from 'react';
import { api, ApiClientError } from '../../core/api';
import { Alert, DateTime, ErrorState, FilePlaceholder, KeyValue, Loading, Modal, SafeImage } from '../../app/ui';
import type { GateRejection, RejectionFiles } from './types';

export function RejectionFilesModal({ rejection, onClose }: { rejection: GateRejection | null; onClose: () => void }) {
  const [files, setFiles] = useState<RejectionFiles | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [purgedAt, setPurgedAt] = useState<string | null | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [refreshed, setRefreshed] = useState(false);

  const load = useCallback(async () => {
    if (!rejection) return;
    setLoading(true);
    setError(null);
    try {
      setFiles(await api.get<RejectionFiles>(`/dashboard/hr/gate-rejections/${rejection.verification_id}/files`));
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 410) {
        setPurgedAt((err.details as { purged_at?: string | null } | null)?.purged_at ?? null);
        setFiles({ live_photo_url: null, gate_id_url: null, registered_photo_url: null, registered_id_url: null, expires_at: null });
      } else setError(err);
    } finally {
      setLoading(false);
    }
  }, [rejection]);

  useEffect(() => {
    setFiles(null);
    setPurgedAt(undefined);
    setRefreshed(false);
    void load();
  }, [load]);

  // A link that fails to load is assumed expired: ask for new links once, then fall back to placeholders.
  const onExpired = useCallback(() => {
    if (refreshed) return;
    setRefreshed(true);
    void load();
  }, [refreshed, load]);

  const img = (src: string | null | undefined, alt: string) => <SafeImage key={src ?? alt} src={src} alt={alt} height={260} onExpired={refreshed ? undefined : onExpired} />;

  return (
    <Modal open={!!rejection} title="Gate rejection review" onClose={onClose} wide>
      {rejection ? (
        <>
          <KeyValue
            items={[
              ['Candidate', `${rejection.candidate.name} · ${rejection.candidate.position}`],
              ['When', <DateTime key="t" value={rejection.timestamp} />],
              ['Guard', rejection.guard.name],
              ['Reason', rejection.reason ?? '—'],
            ]}
          />
          <div style={{ height: 16 }} />
          {purgedAt !== undefined ? (
            <Alert tone="neutral" title="Files deleted per retention policy">
              {purgedAt ? <>Deleted <DateTime value={purgedAt} />.</> : null}
            </Alert>
          ) : null}
          {loading && !files ? <Loading lines={4} /> : null}
          {error ? <ErrorState title="Couldn't load the images" error={error} onRetry={() => void load()} /> : null}
          {files ? (
            <div className="dash-compare">
              <figure>
                <figcaption>Live photo at gate</figcaption>
                {img(files.live_photo_url, 'Live photo taken at the gate')}
              </figure>
              <figure>
                <figcaption>Registered photo</figcaption>
                {img(files.registered_photo_url, 'Registered candidate photo')}
              </figure>
              <figure>
                <figcaption>ID shown at gate</figcaption>
                {files.gate_id_url ? img(files.gate_id_url, 'ID photographed at the gate') : <FilePlaceholder height={260} label={rejection.reason_code === 'NO_ID_PRESENTED' && purgedAt === undefined ? 'No ID presented' : undefined} />}
              </figure>
              <figure>
                <figcaption>Registered ID document</figcaption>
                {img(files.registered_id_url, 'Registered ID document')}
              </figure>
            </div>
          ) : null}
        </>
      ) : null}
    </Modal>
  );
}
