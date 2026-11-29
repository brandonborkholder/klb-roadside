export const MAX_PHOTO_EDGE = 1600;
export const MAX_PHOTO_BYTES = 800_000;
export const JPEG_QUALITY = 0.82;
const MAX_RESIZE_ATTEMPTS = 12;

export type CameraSession = {
  stream: MediaStream;
  digitalZoom: number;
  zoom: number;
  minZoom: number;
  maxZoom: number;
  zoomLabel: string;
  setZoom(zoom: number): Promise<number>;
  stop(): void;
};

export class CameraError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CameraError";
  }
}

export function calculateContainSize(
  width: number,
  height: number,
  maxEdge = MAX_PHOTO_EDGE,
): { width: number; height: number } {
  if (width <= 0 || height <= 0 || maxEdge <= 0) {
    throw new CameraError("The camera returned an invalid image size.");
  }
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

type Rectangle = { x: number; y: number; width: number; height: number };

export function calculateViewfinderCrop(
  sourceWidth: number,
  sourceHeight: number,
  preview: Rectangle,
  outline: Rectangle,
): Rectangle {
  if (sourceWidth <= 0 || sourceHeight <= 0 || preview.width <= 0 || preview.height <= 0) {
    throw new CameraError("The camera returned an invalid preview size.");
  }

  // The measured preview already includes digital zoom. Centered object-fit: cover
  // can extend the displayed image beyond that box along one axis.
  const scale = Math.max(preview.width / sourceWidth, preview.height / sourceHeight);
  const imageLeft = preview.x + (preview.width - sourceWidth * scale) / 2;
  const imageTop = preview.y + (preview.height - sourceHeight * scale) / 2;
  const left = Math.max(0, (outline.x - imageLeft) / scale);
  const top = Math.max(0, (outline.y - imageTop) / scale);
  const right = Math.min(sourceWidth, (outline.x + outline.width - imageLeft) / scale);
  const bottom = Math.min(sourceHeight, (outline.y + outline.height - imageTop) / scale);

  if (right <= left || bottom <= top) {
    throw new CameraError("The capture outline is outside the camera preview.");
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function calculatePinchZoom(
  startingZoom: number,
  startingDistance: number,
  currentDistance: number,
  minZoom = 1,
  maxZoom = 8,
): number {
  if (
    startingZoom <= 0 ||
    startingDistance <= 0 ||
    currentDistance <= 0 ||
    minZoom <= 0 ||
    maxZoom < minZoom
  ) {
    throw new CameraError("The camera received an invalid pinch gesture.");
  }
  return Math.min(maxZoom, Math.max(minZoom, startingZoom * (currentDistance / startingDistance)));
}

function canvasBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob && blob.size > 0) resolve(blob);
        else reject(new CameraError("Chrome could not encode the captured photograph."));
      },
      "image/jpeg",
      JPEG_QUALITY,
    );
  });
}

async function drawToJpeg(
  source: CanvasImageSource,
  crop: Rectangle,
): Promise<Blob> {
  let size = calculateContainSize(crop.width, crop.height);
  const canvas = document.createElement("canvas");

  for (let attempt = 0; attempt < MAX_RESIZE_ATTEMPTS; attempt += 1) {
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new CameraError("Chrome could not prepare the photograph.");
    context.drawImage(
      source,
      crop.x,
      crop.y,
      crop.width,
      crop.height,
      0,
      0,
      size.width,
      size.height,
    );

    // Canvas re-encoding omits EXIF and other source metadata. Reducing pixel
    // area as needed also gives a strict upper bound for the uploaded file.
    const blob = await canvasBlob(canvas);
    if (blob.size <= MAX_PHOTO_BYTES) return blob;
    size = calculateReducedSize(size.width, size.height, blob.size);
  }

  throw new CameraError("Chrome could not reduce the photograph below 800 KB.");
}

export function calculateReducedSize(
  width: number,
  height: number,
  encodedBytes: number,
  maxBytes = MAX_PHOTO_BYTES,
): { width: number; height: number } {
  if (width <= 0 || height <= 0 || encodedBytes <= 0 || maxBytes <= 0) {
    throw new CameraError("The camera returned an invalid image size.");
  }
  const scale = Math.min(0.9, Math.sqrt(maxBytes / encodedBytes) * 0.95);
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

type ZoomCapabilities = MediaTrackCapabilities & {
  zoom?: { min: number; max: number; step?: number };
};

function getZoomCapabilities(track: MediaStreamTrack): ZoomCapabilities["zoom"] | undefined {
  const zoom = (track.getCapabilities?.() as ZoomCapabilities | undefined)?.zoom;
  return zoom && Number.isFinite(zoom.min) && Number.isFinite(zoom.max) ? zoom : undefined;
}

export async function applyCameraZoom(
  track: MediaStreamTrack,
  requestedZoom: number,
): Promise<number | null> {
  const capabilities = getZoomCapabilities(track);
  if (!capabilities) return null;
  const zoom = Math.min(capabilities.max, Math.max(capabilities.min, requestedZoom));
  try {
    await track.applyConstraints({ advanced: [{ zoom } as MediaTrackConstraintSet] });
    return zoom;
  } catch {
    return null;
  }
}

export async function applyPreferredZoom(track: MediaStreamTrack, preferred = 2): Promise<boolean> {
  const zoom = getZoomCapabilities(track);
  if (!zoom) return false;
  if (zoom.min > preferred || zoom.max < preferred) return false;
  try {
    await track.applyConstraints({ advanced: [{ zoom: preferred } as MediaTrackConstraintSet] });
    return true;
  } catch {
    return false;
  }
}

export async function startCamera(video: HTMLVideoElement): Promise<CameraSession> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new CameraError("Camera preview is unavailable in this browser.");
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
    });
    const track = stream.getVideoTracks()[0]!;
    const capabilities = getZoomCapabilities(track);
    const appliedZoom = await applyCameraZoom(track, 2);
    const hardwareZoom = capabilities !== undefined && appliedZoom !== null;
    const initialZoom = appliedZoom ?? 2;
    video.srcObject = stream;
    video.style.setProperty("--camera-digital-zoom", hardwareZoom ? "1" : String(initialZoom));
    await video.play();
    const session: CameraSession = {
      stream,
      digitalZoom: hardwareZoom ? 1 : initialZoom,
      zoom: initialZoom,
      minZoom: hardwareZoom ? capabilities!.min : 1,
      maxZoom: hardwareZoom ? capabilities!.max : 8,
      zoomLabel: `${initialZoom.toFixed(1).replace(/\.0$/, "")}× ${hardwareZoom ? "zoom" : "digital zoom"}`,
      async setZoom(requestedZoom) {
        const zoom = Math.min(session.maxZoom, Math.max(session.minZoom, requestedZoom));
        if (hardwareZoom) {
          const applied = await applyCameraZoom(track, zoom);
          if (applied === null) return session.zoom;
        }
        session.zoom = zoom;
        session.digitalZoom = hardwareZoom ? 1 : zoom;
        session.zoomLabel = `${zoom.toFixed(1).replace(/\.0$/, "")}× ${hardwareZoom ? "zoom" : "digital zoom"}`;
        video.style.setProperty("--camera-digital-zoom", String(session.digitalZoom));
        return zoom;
      },
      stop() {
        stream.getTracks().forEach((track) => track.stop());
        video.srcObject = null;
      },
    };
    return session;
  } catch (error) {
    const name = error instanceof DOMException ? error.name : "";
    const message =
      name === "NotAllowedError"
        ? "Camera permission was denied. Allow it in Chrome site settings or choose a photo."
        : "The rear camera could not be started. You can choose a photo instead.";
    throw new CameraError(message);
  }
}

export function captureVideoFrame(video: HTMLVideoElement, outline: HTMLElement): Promise<Blob> {
  const crop = calculateViewfinderCrop(
    video.videoWidth,
    video.videoHeight,
    video.getBoundingClientRect(),
    outline.getBoundingClientRect(),
  );
  return drawToJpeg(video, crop);
}

export async function resizePhotoFile(file: File): Promise<Blob> {
  if (!file.type.startsWith("image/")) {
    throw new CameraError("Choose an image file.");
  }
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
    try {
      return await drawToJpeg(bitmap, { x: 0, y: 0, width: bitmap.width, height: bitmap.height });
    } finally {
      bitmap.close();
    }
  } catch (error) {
    if (error instanceof CameraError) throw error;
    throw new CameraError("Chrome could not read that photograph.");
  }
}
