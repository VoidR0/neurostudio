// Serverless-функция запуска генерации видео (fal.ai + Replicate fallback)
// Ключи хранятся только на сервере в переменных окружения Vercel:
// FAL_KEY и/или REPLICATE_API_TOKEN

const rateLimitMap = new Map();
const WINDOW_MS = 10 * 60 * 1000; // 10 минут
const MAX_REQUESTS_PER_WINDOW = 5; // лимит с одного IP за 10 минут
const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4 МБ (лимит тела запроса Vercel — 4.5 МБ)

const CONSISTENCY_SUFFIX_RU =
  'Сохраняй внешность, лицо и одежду с фото неизменными. Фотореалистичное видео, стабильный главный объект, без искажений лица и тела.';
const CONSISTENCY_SUFFIX_EN =
  'Keep the subject appearance, face, identity, and clothing from the input image completely unchanged. Photorealistic cinematic video, stable main subject, smooth motion, no face or body distortion.';

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = rateLimitMap.get(ip);
  if (!entry || now - entry.windowStart > WINDOW_MS) {
    rateLimitMap.set(ip, { windowStart: now, count: 1 });
    return { allowed: true, remaining: MAX_REQUESTS_PER_WINDOW - 1 };
  }
  if (entry.count >= MAX_REQUESTS_PER_WINDOW) {
    const retryAfterSec = Math.ceil((WINDOW_MS - (now - entry.windowStart)) / 1000);
    return { allowed: false, retryAfterSec };
  }
  entry.count += 1;
  return { allowed: true, remaining: MAX_REQUESTS_PER_WINDOW - entry.count };
}

function buildFinalPrompt(userPrompt, audioEnabled) {
  const clean = (userPrompt || '').trim();
  const audioHint = audioEnabled
    ? 'With natural atmospheric sound effects matching the scene.'
    : '';
  return `${clean}. ${CONSISTENCY_SUFFIX_RU} ${CONSISTENCY_SUFFIX_EN} ${audioHint}`.trim();
}

async function callFalQueue(modelId, payload, falKey) {
  const resp = await fetch(`https://queue.fal.run/${modelId}`, {
    method: 'POST',
    headers: {
      Authorization: `Key ${falKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.detail || data.message || `fal.ai HTTP ${resp.status}`);
  }
  return {
    provider: 'fal',
    modelId,
    requestId: data.request_id,
    statusUrl: data.status_url,
    responseUrl: data.response_url,
  };
}

async function callReplicate(modelPath, input, replicateToken) {
  const resp = await fetch(`https://api.replicate.com/v1/models/${modelPath}/predictions`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${replicateToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ input }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.detail || data.error || `Replicate HTTP ${resp.status}`);
  }
  return {
    provider: 'replicate',
    modelId: modelPath,
    requestId: data.id,
    statusUrl: data.urls?.get || `https://api.replicate.com/v1/predictions/${data.id}`,
  };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Метод не поддерживается' });
  }

  const ip = getClientIp(req);
  const limit = checkRateLimit(ip);
  if (!limit.allowed) {
    return res.status(429).json({
      error: `Слишком много запросов с вашего устройства. Попробуйте снова через ${limit.retryAfterSec} сек.`,
    });
  }

  const falKey = process.env.FAL_KEY;
  const replicateToken = process.env.REPLICATE_API_TOKEN;

  // Честный демо-режим, если ключи не заданы
  if (!falKey && !replicateToken) {
    return res.status(200).json({
      demo: true,
      message:
        'На сервере не добавлен API-ключ (FAL_KEY или REPLICATE_API_TOKEN). Включён демо-режим: настоящая генерация облачной нейросетью недоступна.',
    });
  }

  try {
    const {
      imageDataUrl,
      prompt,
      aspectRatio = '9:16',
      duration = '5',
      quality = '720p',
      audio = true,
      preferredEngine = 'auto',
    } = req.body || {};

    if (!imageDataUrl || typeof imageDataUrl !== 'string' || !imageDataUrl.startsWith('data:image/')) {
      return res.status(400).json({ error: 'Загрузите фотографию (JPG, PNG или WebP).' });
    }

    const approxBytes = Math.ceil((imageDataUrl.length * 3) / 4);
    if (approxBytes > MAX_IMAGE_BYTES) {
      return res.status(413).json({
        error: 'Фото слишком тяжёлое даже после сжатия (лимит 4 МБ). Выберите другое фото.',
      });
    }

    if (!prompt || typeof prompt !== 'string' || prompt.trim().length < 5) {
      return res.status(400).json({ error: 'Опишите, что должно происходить в видео (минимум 5 символов).' });
    }

    const finalPrompt = buildFinalPrompt(prompt, Boolean(audio));
    const resolutionFal = quality === '1080p' ? '1080p' : quality === '540p' ? '540p' : '720p';
    const durStr = String(duration === '8' || duration === '10' ? duration : '5');

    // Цепочка моделей с автоматическим переключением при сбое
    const attempts = [];

    if (falKey) {
      if (preferredEngine === 'kling') {
        attempts.push(() =>
          callFalQueue(
            'fal-ai/kling-video/v2.5-turbo/pro/image-to-video',
            {
              prompt: finalPrompt,
              image_url: imageDataUrl,
              duration: durStr === '8' ? '10' : durStr,
              aspect_ratio: aspectRatio === '4:5' ? '9:16' : aspectRatio,
            },
            falKey
          )
        );
      }
      // Основная модель PixVerse v5
      attempts.push(() =>
        callFalQueue(
          'fal-ai/pixverse/v5/image-to-video',
          {
            prompt: finalPrompt,
            image_url: imageDataUrl,
            aspect_ratio: aspectRatio === '4:5' ? '3:4' : aspectRatio,
            duration: durStr === '10' ? '8' : durStr,
            resolution: resolutionFal,
          },
          falKey
        )
      );
      // Резервная модель Kling v2.5 Turbo Pro
      if (preferredEngine !== 'kling') {
        attempts.push(() =>
          callFalQueue(
            'fal-ai/kling-video/v2.5-turbo/pro/image-to-video',
            {
              prompt: finalPrompt,
              image_url: imageDataUrl,
              duration: durStr === '8' ? '10' : durStr,
              aspect_ratio: aspectRatio === '4:5' ? '9:16' : aspectRatio,
            },
            falKey
          )
        );
      }
    }

    if (replicateToken) {
      const wanModel =
        quality === '720p' || quality === '1080p'
          ? 'wavespeedai/wan-2.1-i2v-720p'
          : 'wavespeedai/wan-2.1-i2v-480p';
      attempts.push(() =>
        callReplicate(
          wanModel,
          {
            image: imageDataUrl,
            prompt: finalPrompt,
          },
          replicateToken
        )
      );
    }

    const errors = [];
    for (const runAttempt of attempts) {
      try {
        const job = await runAttempt();
        return res.status(200).json({
          demo: false,
          remainingQuota: limit.remaining,
          ...job,
        });
      } catch (err) {
        errors.push(err.message);
      }
    }

    return res.status(502).json({
      error: `Все подключённые нейросети временно недоступны или вернули ошибку: ${errors.join(' | ')}`,
    });
  } catch (err) {
    return res.status(500).json({
      error: err.message || 'Внутренняя ошибка сервера при запуске генерации.',
    });
  }
}
