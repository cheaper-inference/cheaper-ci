// These labels must be operator-approved cloud routes. A label alone cannot attest runner ownership.
function cloudLabel(label) {
  if (
    typeof label !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(label) ||
    /^(?:self-hosted$|cci-)/i.test(label)
  )
    throw new Error('Expected a single cloud runner label outside the local runner namespace');
  return label;
}

function number(value, key, positive = false) {
  if (!Number.isFinite(value) || (positive ? value <= 0 : value < 0)) {
    throw new Error(`${key} must be a ${positive ? 'positive' : 'nonnegative'} finite number`);
  }
}

// Both the hosted-label router and the executor scheduler use this billing model.
export function estimateOffer({
  durationSeconds,
  speed,
  queueSeconds,
  roundSeconds,
  perMinute,
  markupPercent = 0,
  startupSeconds = 0,
}) {
  const runtime = durationSeconds / speed + startupSeconds;
  const seconds = runtime + queueSeconds;
  const billedSeconds = Math.ceil(runtime / roundSeconds) * roundSeconds;
  const baseUsd = (billedSeconds / 60) * perMinute;
  const markupUsd = baseUsd * (markupPercent / 100);
  const estimatedUsd = baseUsd + markupUsd;
  if (
    !Number.isSafeInteger(billedSeconds) ||
    billedSeconds < 1 ||
    !Number.isFinite(estimatedUsd + seconds)
  ) {
    throw new Error('Cloud estimate exceeds supported numeric range');
  }
  return { seconds, billedSeconds, baseUsd, markupUsd, estimatedUsd };
}

// All prices are modeled USD for one job. Queue time affects the deadline, never the billed duration.
export function chooseCloud(
  offers = [],
  { durationSeconds = 300, deadlineSeconds, defaultLabel = 'ubuntu-latest', markupPercent = 0 } = {},
) {
  if (!Array.isArray(offers)) throw new Error('Expected an array of cloud offers');
  cloudLabel(defaultLabel);
  number(durationSeconds, 'durationSeconds', true);
  number(markupPercent, 'markupPercent');
  if (deadlineSeconds !== undefined) number(deadlineSeconds, 'deadlineSeconds', true);

  const labels = new Set(),
    choices = [];
  for (const offer of offers) {
    if (!offer || typeof offer !== 'object' || Array.isArray(offer)) throw new Error('Invalid cloud offer');
    const {
      label,
      provider = label,
      perMinute,
      roundSeconds = 60,
      speed = 1,
      queueSeconds = 0,
      available = true,
    } = offer;
    cloudLabel(label);
    if (labels.has(label.toLowerCase())) throw new Error('Duplicate cloud runner label');
    labels.add(label.toLowerCase());
    if (typeof provider !== 'string' || !provider.trim() || /[\x00-\x1f\x7f]/.test(provider)) {
      throw new Error('Expected a single-line provider name');
    }
    if (typeof available !== 'boolean') throw new Error('available must be a boolean');
    if (!Number.isSafeInteger(roundSeconds) || roundSeconds < 1) {
      throw new Error('roundSeconds must be a positive integer');
    }
    number(speed, 'speed', true);
    number(queueSeconds, 'queueSeconds');
    number(perMinute, 'perMinute');
    if (!available) continue;

    choices.push({
      label,
      provider,
      ...estimateOffer({ durationSeconds, speed, queueSeconds, roundSeconds, perMinute, markupPercent }),
    });
  }

  if (!choices.length) {
    return {
      label: defaultLabel,
      provider: 'default',
      seconds: null,
      billedSeconds: null,
      baseUsd: null,
      markupUsd: null,
      estimatedUsd: null,
      reason: 'No available cloud offers. Using the default label without a price or duration estimate.',
    };
  }
  const eligible = choices.filter((o) => deadlineSeconds === undefined || o.seconds <= deadlineSeconds);
  const [chosen] = eligible.length
    ? eligible.sort((a, b) => a.estimatedUsd - b.estimatedUsd || a.seconds - b.seconds)
    : choices.sort((a, b) => a.seconds - b.seconds || a.estimatedUsd - b.estimatedUsd);
  const reason = !eligible.length
    ? 'Fastest estimated cloud option. No offer meets the deadline.'
    : deadlineSeconds === undefined
      ? 'Lowest estimated cloud cost.'
      : 'Lowest estimated cloud cost within the deadline.';
  const result = { ...chosen, reason };
  for (const field of ['baseUsd', 'markupUsd', 'estimatedUsd'])
    result[field] = Number(result[field].toFixed(10));
  return result;
}
