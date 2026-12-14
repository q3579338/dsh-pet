/** 连续语音的本地分句：保留开头、短暂停顿合并，根据说话时长和停顿调整收尾时间。 */
import { floatToPcm16, HEAR_SAMPLE_RATE } from '../../shared/hear.ts';

const SAMPLES_PER_MS = HEAR_SAMPLE_RATE / 1000;
const PREFIX_SAMPLES = 256 * SAMPLES_PER_MS;

/** 分句不依赖浏览器，便于检查开头、尾音与长句上限。 */
export function createSpeechSegmenter(callbacks: {
  begin(): void;
  chunk(pcm: Uint8Array): void;
  /** 从最后一个有声采样块到本次切句的时长，包括触发切句的静音块。 */
  end(quietMs: number): void;
}): (values: Float32Array) => void {
  let speaking = false,
    loud = 0,
    quiet = 0,
    quietFloor = 0,
    clearSilence = 0,
    voiced = 0,
    pauses = 0,
    voicedAtPause = 0,
    prefixSamples = 0,
    elapsed = 0;
  let prefix: Float32Array[] = [];
  const chunk = (samples: Float32Array): void => {
    const pcm = floatToPcm16(samples);
    const bytes = new Uint8Array(pcm.length * 2),
      view = new DataView(bytes.buffer);
    for (let i = 0; i < pcm.length; i++) view.setInt16(i * 2, pcm[i], true);
    callbacks.chunk(bytes);
  };
  return (values) => {
    if (!values.length) return;
    let energy = 0;
    for (const value of values) energy += value * value;
    const rms = Math.sqrt(energy / values.length),
      ms = values.length / SAMPLES_PER_MS;
    if (!speaking) {
      prefix.push(new Float32Array(values));
      prefixSamples += values.length;
      loud = rms >= 0.012 ? loud + ms : 0;
      // 按采样保留最近 256ms，遇到更大的有声块也不裁掉起音。
      const keep = Math.max(PREFIX_SAMPLES, loud * SAMPLES_PER_MS);
      while (prefixSamples > keep) {
        const drop = Math.min(prefixSamples - keep, prefix[0].length);
        if (drop === prefix[0].length) prefix.shift();
        else prefix[0] = prefix[0].subarray(drop);
        prefixSamples -= drop;
      }
      if (loud < 96) return;
      speaking = true;
      voiced = loud;
      pauses = 0;
      voicedAtPause = 0;
      clearSilence = 0;
      quiet = 0;
      elapsed = prefixSamples / SAMPLES_PER_MS;
      callbacks.begin();
      for (const samples of prefix) chunk(samples);
      prefix = [];
      prefixSamples = 0;
      return;
    }
    chunk(values);
    elapsed += ms;
    if (rms < 0.008) {
      quietFloor = quiet ? Math.min(quietFloor, rms) : rms;
      clearSilence = rms < 0.003 ? clearSilence + ms : 0;
      quiet += ms;
    } else {
      if (quiet >= 160) {
        pauses++;
        voicedAtPause = voiced;
      }
      voiced += ms;
      clearSilence = 0;
      quiet = 0;
    }
    // 一次短开场后的连贯正文也能提前收尾；句中思考、反复停顿和长句仍留足气口。
    const short = voiced < 480;
    const resumed = pauses === 1 && voicedAtPause < 480 && voiced - voicedAtPause >= 768 && clearSilence >= 128;
    let tail = !short && voiced < 4000 && (!pauses || resumed) ? 256 : 320;
    if (short && quietFloor >= 0.001) tail = 352;
    // “西”等轻起音可能还没达到有声阈值。只在音量回升时短暂等候，不重置静音计时。
    const rising = rms > quietFloor + 0.0005 && quiet < (short ? 480 : tail + 64);
    if ((quiet >= tail && !rising) || elapsed >= 28000) {
      const silence = quiet;
      speaking = false;
      loud = 0;
      quiet = 0;
      prefix = [];
      callbacks.end(silence);
    }
  };
}

/** 共用一条已有麦克风流，处理器输出始终置零，避免回放录音。 */
export async function captureContinuousSpeech(
  stream: MediaStream,
  callbacks: Parameters<typeof createSpeechSegmenter>[0],
): Promise<() => void> {
  const context = new AudioContext({ sampleRate: HEAR_SAMPLE_RATE });
  const source = context.createMediaStreamSource(stream),
    processor = context.createScriptProcessor(512, 1, 1);
  const feed = createSpeechSegmenter(callbacks);
  processor.onaudioprocess = (event) => {
    event.outputBuffer.getChannelData(0).fill(0);
    feed(event.inputBuffer.getChannelData(0));
  };
  source.connect(processor);
  processor.connect(context.destination);
  try {
    await context.resume();
  } catch {
    source.disconnect();
    processor.disconnect();
    await context.close();
    throw new Error('麦克风无法启动。');
  }
  return () => {
    processor.onaudioprocess = null;
    source.disconnect();
    processor.disconnect();
    void context.close().catch(() => {});
  };
}
