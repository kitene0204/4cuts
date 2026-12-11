import {
  BufferTarget,
  CanvasSource,
  Mp4OutputFormat,
  Output,
  Quality,
  canEncodeVideo,
} from 'mediabunny';

/**
 * Video recording and speed-adjusted timelapse video exporter.
 */

export interface RecordedVideoFrame {
  dataUrl: string; // JPEG/PNG snapshot of booth or camera frame
  timestamp: number;
}

export interface ExportedVideoResult {
  blob: Blob;
  extension: 'mp4' | 'webm';
  mimeType: string;
}

const DEFAULT_FRAME_DELAY_MS = 120;
const MIN_RAW_DELAY_MS = 30;
const MAX_RAW_DELAY_MS = 1000;
const MIN_PLAYBACK_DELAY_MS = 20;
const SINGLE_FRAME_DURATION_MS = 1000;

const MP4_RECORDER_CANDIDATES = [
  'video/mp4;codecs=avc1.42E01E',
  'video/mp4;codecs=avc1.42001f',
  'video/mp4;codecs=avc1',
  'video/mp4;codecs=h264',
  'video/mp4',
] as const;

const WEBM_RECORDER_CANDIDATES = [
  'video/webm;codecs=vp9',
  'video/webm;codecs=vp8',
  'video/webm',
] as const;

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Failed to load recorded video frame.'));
    img.src = src;
  });
}

function clampRawDelay(diff: number): number {
  if (!Number.isFinite(diff) || diff <= 0) {
    return DEFAULT_FRAME_DELAY_MS;
  }
  return Math.max(MIN_RAW_DELAY_MS, Math.min(diff, MAX_RAW_DELAY_MS));
}

function computeFrameDurationMs(
  frames: RecordedVideoFrame[],
  index: number,
  speedMultiplier: number
): number {
  if (frames.length <= 1) {
    return SINGLE_FRAME_DURATION_MS;
  }

  const safeSpeed =
    Number.isFinite(speedMultiplier) && speedMultiplier > 0 ? speedMultiplier : 1.0;

  let rawDelay: number;
  if (index < frames.length - 1) {
    rawDelay = clampRawDelay(frames[index + 1].timestamp - frames[index].timestamp);
  } else {
    rawDelay = clampRawDelay(frames[index].timestamp - frames[index - 1].timestamp);
  }

  return Math.max(MIN_PLAYBACK_DELAY_MS, Math.round(rawDelay / safeSpeed));
}

function drawFrameToCanvas(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  width: number,
  height: number
): void {
  ctx.fillStyle = '#000000';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);
}

async function encodeWithMediabunny(
  frames: RecordedVideoFrame[],
  firstImg: HTMLImageElement,
  width: number,
  height: number,
  speedMultiplier: number,
  hardwareAcceleration: 'no-preference' | 'prefer-software',
  onProgress?: (percent: number) => void
): Promise<ExportedVideoResult> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not acquire 2D canvas context for MP4 encoding.');
  }

  const target = new BufferTarget();
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: 'in-memory' }),
    target,
  });

  const videoSource = new CanvasSource(canvas, {
    codec: 'avc',
    quality: new Quality('high'),
    keyFrameInterval: 2,
    hardwareAcceleration,
  });

  output.addVideoTrack(videoSource);
  await output.start();

  try {
    let currentTimeSec = 0;

    for (let i = 0; i < frames.length; i++) {
      let frameImg: HTMLImageElement;
      if (i === 0) {
        frameImg = firstImg;
      } else {
        try {
          frameImg = await loadImage(frames[i].dataUrl);
        } catch {
          continue;
        }
      }

      drawFrameToCanvas(ctx, frameImg, width, height);

      const durationSec = computeFrameDurationMs(frames, i, speedMultiplier) / 1000;
      await videoSource.add(currentTimeSec, durationSec);
      currentTimeSec += durationSec;

      onProgress?.(Math.min(95, Math.round(((i + 1) / frames.length) * 95)));
    }

    videoSource.close();
    await output.finalize();

    if (!target.buffer || target.buffer.byteLength === 0) {
      throw new Error('MP4 encoding produced an empty buffer.');
    }

    onProgress?.(100);

    return {
      blob: new Blob([target.buffer], { type: 'video/mp4' }),
      extension: 'mp4',
      mimeType: 'video/mp4',
    };
  } catch (err) {
    await output.cancel().catch(() => {});
    throw err;
  }
}

function findSupportedRecorderMimeType(candidates: readonly string[]): string | null {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return null;
  }
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) ?? null;
}

function createMediaRecorder(stream: MediaStream, mimeType: string): MediaRecorder {
  try {
    return new MediaRecorder(stream, {
      mimeType,
      videoBitsPerSecond: 4_000_000,
    });
  } catch {
    return new MediaRecorder(stream, { mimeType });
  }
}

function encodeWithMediaRecorder(
  frames: RecordedVideoFrame[],
  firstImg: HTMLImageElement,
  width: number,
  height: number,
  speedMultiplier: number,
  mimeType: string,
  extension: 'mp4' | 'webm',
  onProgress?: (percent: number) => void
): Promise<ExportedVideoResult> {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      reject(new Error('Could not acquire 2D canvas context for video recording.'));
      return;
    }

    const stream = canvas.captureStream(30);
    const stopStreamTracks = () => {
      stream.getTracks().forEach((track) => track.stop());
    };

    let mediaRecorder: MediaRecorder;
    try {
      mediaRecorder = createMediaRecorder(stream, mimeType);
    } catch (err) {
      stopStreamTracks();
      reject(err);
      return;
    }

    const chunks: Blob[] = [];
    const outputMimeType = extension === 'mp4' ? 'video/mp4' : 'video/webm';

    mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };

    mediaRecorder.onstop = () => {
      stopStreamTracks();
      onProgress?.(100);
      resolve({
        blob: new Blob(chunks, { type: outputMimeType }),
        extension,
        mimeType: outputMimeType,
      });
    };

    mediaRecorder.onerror = (err) => {
      stopStreamTracks();
      reject(err);
    };

    mediaRecorder.start();

    let currentFrameIndex = 0;

    const drawNextFrame = async () => {
      if (currentFrameIndex >= frames.length) {
        const lastDelay = computeFrameDurationMs(frames, frames.length - 1, speedMultiplier);
        setTimeout(() => {
          if (mediaRecorder.state !== 'inactive') {
            mediaRecorder.stop();
          }
        }, Math.max(150, lastDelay));
        return;
      }

      const idx = currentFrameIndex;
      currentFrameIndex++;

      try {
        const frameImg = idx === 0 ? firstImg : await loadImage(frames[idx].dataUrl);
        drawFrameToCanvas(ctx, frameImg, width, height);
        onProgress?.(Math.min(95, Math.round(((idx + 1) / frames.length) * 95)));
      } catch {
        // Skip corrupt frame and continue
      }

      const delay = computeFrameDurationMs(frames, idx, speedMultiplier);
      setTimeout(() => {
        void drawNextFrame();
      }, delay);
    };

    void drawNextFrame();
  });
}

export async function generateTimelapseVideo(
  frames: RecordedVideoFrame[],
  speedMultiplier: number = 1.0, // 1.0, 1.5, 2.0, 3.0, 4.0
  onProgress?: (percent: number) => void
): Promise<ExportedVideoResult> {
  if (frames.length === 0) {
    throw new Error('No recorded video frames available.');
  }

  const firstImg = await loadImage(frames[0].dataUrl);
  // H.264 requires even dimensions
  const width = Math.max(2, (firstImg.naturalWidth || firstImg.width || 640) & ~1);
  const height = Math.max(2, (firstImg.naturalHeight || firstImg.height || 480) & ~1);

  // Tier 1: Fast offline H.264 MP4 encoding via WebCodecs + mediabunny
  if (typeof VideoEncoder !== 'undefined') {
    const quality = new Quality('high');
    const accelModes: Array<'no-preference' | 'prefer-software'> = [
      'no-preference',
      'prefer-software',
    ];

    for (const hw of accelModes) {
      try {
        const supported = await canEncodeVideo('avc', {
          width,
          height,
          quality,
          hardwareAcceleration: hw,
        });
        if (!supported) continue;

        return await encodeWithMediabunny(
          frames,
          firstImg,
          width,
          height,
          speedMultiplier,
          hw,
          onProgress
        );
      } catch (err) {
        console.warn(`WebCodecs H.264 MP4 export (${hw}) failed:`, err);
      }
    }
  }

  // Tier 2: Native MediaRecorder MP4 (e.g., Safari/iOS or modern Chromium)
  const mp4MimeType = findSupportedRecorderMimeType(MP4_RECORDER_CANDIDATES);
  if (mp4MimeType) {
    return encodeWithMediaRecorder(
      frames,
      firstImg,
      width,
      height,
      speedMultiplier,
      mp4MimeType,
      'mp4',
      onProgress
    );
  }

  // Tier 3: Last-resort MediaRecorder WebM when no MP4 encoder is supported
  const webmMimeType = findSupportedRecorderMimeType(WEBM_RECORDER_CANDIDATES);
  if (webmMimeType) {
    return encodeWithMediaRecorder(
      frames,
      firstImg,
      width,
      height,
      speedMultiplier,
      webmMimeType,
      'webm',
      onProgress
    );
  }

  throw new Error('이 브라우저에서는 동영상 인코딩을 지원하지 않습니다.');
}
