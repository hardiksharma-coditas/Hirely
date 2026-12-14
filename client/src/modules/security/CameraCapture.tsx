// Camera capture (spec 05 §5.4): in-page camera (getUserMedia) → review → use; fallbacks: native
// capture input, and an always-visible "Upload from device". The camera is requested only on "Take"
// and the stream is stopped as soon as capture ends or the component unmounts.
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ACCEPTED_UPLOAD, drawToJpeg, ImageProcessingError, processImageFile } from './image';

type Facing = 'user' | 'environment';
export type CameraErrorKind = 'denied' | 'no-camera' | 'in-use' | 'insecure' | 'unsupported' | 'other' | 'processing';

// Remembered for the session only (in memory, never persisted).
let lastLiveFacing: Facing = 'environment';

export function classifyCameraError(err: unknown): CameraErrorKind {
  const name = (err as { name?: string })?.name ?? '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') return 'denied';
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') return 'no-camera';
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return 'in-use';
  return 'other';
}

export function cameraAvailable(): { ok: true } | { ok: false; kind: 'insecure' | 'unsupported' } {
  if (typeof window !== 'undefined' && window.isSecureContext === false) return { ok: false, kind: 'insecure' };
  if (typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    return { ok: false, kind: 'unsupported' };
  }
  return { ok: true };
}

const ERROR_TEXT: Record<CameraErrorKind, string> = {
  denied: 'Camera access is blocked for this site.',
  'no-camera': 'No camera was found on this device.',
  'in-use': 'The camera is being used by another app. Close it and try again.',
  insecure: 'The camera only works over a secure (HTTPS) connection. Use the phone camera or upload a photo instead.',
  unsupported: "This browser can't open the camera here. Use the phone camera or upload a photo instead.",
  other: "The camera couldn't be started.",
  processing: "The photo couldn't be processed.",
};

export interface CameraCaptureProps {
  kind: 'live' | 'id';
  /** Visible label, e.g. "Live photo". */
  label: string;
  /** Object URL of the current capture (owned by the parent), or null. */
  previewUrl: string | null;
  onCapture: (blob: Blob) => void;
  onOpenPreview?: () => void;
  disabled?: boolean;
}

type Mode = 'idle' | 'starting' | 'live' | 'review' | 'processing';

export function CameraCapture({ kind, label, previewUrl, onCapture, onOpenPreview, disabled }: CameraCaptureProps) {
  const [mode, setMode] = useState<Mode>('idle');
  const [error, setError] = useState<{ kind: CameraErrorKind; detail?: string } | null>(null);
  const [facing, setFacing] = useState<Facing>(kind === 'id' ? 'environment' : lastLiveFacing);
  const [pending, setPending] = useState<{ blob: Blob; url: string } | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const nativeInputRef = useRef<HTMLInputElement | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const ids = useId();

  const stopStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
  }, []);

  // Stop the camera and free the pending preview when leaving the screen.
  useEffect(
    () => () => {
      stopStream();
    },
    [stopStream],
  );
  useEffect(() => () => {
    if (pending) URL.revokeObjectURL(pending.url);
  }, [pending]);

  const start = useCallback(
    async (useFacing: Facing = facing) => {
      setError(null);
      const avail = cameraAvailable();
      if (!avail.ok) {
        if (avail.kind === 'insecure') console.warn('[security] Camera API unavailable: page is not served over HTTPS. Deployments must use HTTPS.');
        setError({ kind: avail.kind });
        setMode('idle');
        return;
      }
      stopStream();
      setMode('starting');
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: useFacing }, width: { ideal: 1920 }, height: { ideal: 1080 } },
          audio: false,
        });
        streamRef.current = stream;
        setMode('live');
        // The <video> is rendered once mode = 'live'; attach on the next frame.
        requestAnimationFrame(() => {
          if (videoRef.current && streamRef.current) {
            videoRef.current.srcObject = streamRef.current;
            void videoRef.current.play().catch(() => undefined);
          }
        });
      } catch (err) {
        stopStream();
        setMode('idle');
        setError({ kind: classifyCameraError(err) });
      }
    },
    [facing, stopStream],
  );

  const switchCamera = () => {
    const next: Facing = facing === 'user' ? 'environment' : 'user';
    setFacing(next);
    if (kind === 'live') lastLiveFacing = next;
    void start(next);
  };

  const shutter = async () => {
    const v = videoRef.current;
    if (!v || !v.videoWidth) return;
    setMode('processing');
    try {
      const blob = await drawToJpeg(v, v.videoWidth, v.videoHeight);
      stopStream();
      if (kind === 'live') lastLiveFacing = facing;
      setPending({ blob, url: URL.createObjectURL(blob) });
      setMode('review');
    } catch (err) {
      setError({ kind: 'processing', detail: err instanceof Error ? err.message : undefined });
      setMode('live');
    }
  };

  const acceptPending = () => {
    if (!pending) return;
    onCapture(pending.blob);
    setPending(null);
    setMode('idle');
  };

  const retake = () => {
    setPending(null);
    void start();
  };

  const cancel = () => {
    stopStream();
    setPending(null);
    setMode('idle');
  };

  const onFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    stopStream();
    setError(null);
    setMode('processing');
    try {
      const blob = await processImageFile(file);
      onCapture(blob);
      setMode('idle');
    } catch (err) {
      setMode('idle');
      setError({ kind: 'processing', detail: err instanceof ImageProcessingError ? err.message : undefined });
    }
  };

  const showFallbacks = error !== null && error.kind !== 'processing';

  return (
    <div className="sec-capture" data-kind={kind}>
      {mode === 'live' || mode === 'starting' || (mode === 'processing' && streamRef.current) ? (
        <div className="sec-viewfinder" role="group" aria-label={`${label} camera`}>
          <video ref={videoRef} playsInline muted autoPlay className="sec-video" />
          <div className={`sec-guide sec-guide-${kind}`} aria-hidden="true" />
          {mode === 'starting' && <p className="sec-hint sec-overlay-hint">Allow camera access to take the photo</p>}
          <div className="sec-viewfinder-bar">
            <button type="button" className="sec-btn sec-btn-ghost" onClick={cancel}>
              Cancel
            </button>
            <button type="button" className="sec-shutter" onClick={shutter} disabled={mode !== 'live'} aria-label="Take photo" />
            <button type="button" className="sec-btn sec-btn-ghost" onClick={switchCamera} aria-label="Switch camera" disabled={mode !== 'live'}>
              ⟲ Switch
            </button>
          </div>
        </div>
      ) : mode === 'review' && pending ? (
        <div className="sec-review">
          <img src={pending.url} alt={`${label} (review)`} className="sec-img" />
          <div className="sec-row">
            <button type="button" className="sec-btn" onClick={retake}>
              Retake
            </button>
            <button type="button" className="sec-btn sec-btn-primary" onClick={acceptPending}>
              Use photo
            </button>
          </div>
        </div>
      ) : (
        <div className="sec-capture-idle">
          {previewUrl ? (
            <button type="button" className="sec-img-btn" onClick={onOpenPreview} aria-label={`View ${label} full screen`}>
              <img src={previewUrl} alt={label} className="sec-img" />
            </button>
          ) : (
            <div className="sec-img-placeholder">{mode === 'processing' ? 'Processing…' : 'Not captured yet'}</div>
          )}
          <button type="button" className="sec-btn sec-btn-primary sec-btn-block" onClick={() => void start()} disabled={disabled || mode === 'processing'}>
            📷 {previewUrl ? 'Retake' : 'Take'}
          </button>
        </div>
      )}

      {error && (
        <div className={`sec-cam-error ${error.kind === 'denied' ? 'sec-cam-denied' : ''}`} role="alert">
          <p>
            <strong>{ERROR_TEXT[error.kind]}</strong>
            {error.detail ? ` ${error.detail}` : ''}
          </p>
          {error.kind === 'denied' && (
            <div className="sec-help">
              <p>To allow the camera:</p>
              <ul>
                <li>
                  <b>Chrome (Android):</b> tap the icon left of the address bar → <i>Permissions</i> → <i>Camera</i> → <i>Allow</i>.
                </li>
                <li>
                  <b>Safari (iPhone/iPad):</b> tap <i>aA</i> in the address bar → <i>Website Settings</i> → <i>Camera</i> → <i>Allow</i>, or Settings →
                  Safari → Camera.
                </li>
              </ul>
            </div>
          )}
          {showFallbacks && (
            <div className="sec-row sec-wrap">
              {error.kind !== 'insecure' && error.kind !== 'unsupported' && (
                <button type="button" className="sec-btn" onClick={() => void start()}>
                  Try again
                </button>
              )}
              <button type="button" className="sec-btn" onClick={() => nativeInputRef.current?.click()}>
                Use phone camera app
              </button>
            </div>
          )}
        </div>
      )}

      <label className="sec-link" htmlFor={`${ids}-upload`}>
        Upload from device
      </label>
      <input
        id={`${ids}-upload`}
        ref={uploadInputRef}
        type="file"
        accept={ACCEPTED_UPLOAD}
        className="sec-visually-hidden"
        onChange={onFile}
        data-testid={`upload-${kind}`}
      />
      <input
        ref={nativeInputRef}
        type="file"
        accept="image/*"
        capture={kind === 'id' ? 'environment' : facing}
        className="sec-visually-hidden"
        onChange={onFile}
        tabIndex={-1}
        aria-hidden="true"
      />
    </div>
  );
}
