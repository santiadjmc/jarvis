pub const TARGET_RATE: u32 = 16_000;
pub const FRAME_SAMPLES: usize = 320;

pub fn i16_to_f32(samples: &[i16]) -> Vec<f32> {
    samples.iter().map(|s| *s as f32 / 32768.0).collect()
}

pub fn f32_to_i16(samples: &[f32]) -> Vec<i16> {
    samples
        .iter()
        .map(|s| (s.clamp(-1.0, 1.0) * 32767.0).round() as i16)
        .collect()
}

pub fn rms(samples: &[i16]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum: f64 = samples
        .iter()
        .map(|s| {
            let v = *s as f64 / 32768.0;
            v * v
        })
        .sum();
    (sum / samples.len() as f64).sqrt() as f32
}

#[cfg(test)]
pub fn rms_f32(samples: &[f32]) -> f32 {
    if samples.is_empty() {
        return 0.0;
    }
    let sum: f64 = samples.iter().map(|s| (*s as f64) * (*s as f64)).sum();
    (sum / samples.len() as f64).sqrt() as f32
}

pub fn meter(rms: f32) -> f32 {
    if rms <= 0.0 {
        return 0.0;
    }
    let db = 20.0 * rms.log10();
    ((db + 55.0) / 50.0).clamp(0.0, 1.0)
}

pub fn pcm_bytes(samples: &[i16]) -> Vec<u8> {
    let mut out = Vec::with_capacity(samples.len() * 2);
    for sample in samples {
        out.extend_from_slice(&sample.to_le_bytes());
    }
    out
}

pub fn pcm_from_bytes(bytes: &[u8]) -> Vec<i16> {
    bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| i16::from_le_bytes(*pair))
        .collect()
}

pub struct Resampler {
    step: f64,
    position: f64,
    previous: f32,
    carry: Vec<f32>,
    acc: f64,
    acc_weight: f64,
    boundary: f64,
}

impl Resampler {
    pub fn new(from: u32, to: u32) -> Self {
        let step = from.max(1) as f64 / to.max(1) as f64;
        Self {
            step,
            position: 0.0,
            previous: 0.0,
            carry: Vec::new(),
            acc: 0.0,
            acc_weight: 0.0,
            boundary: step,
        }
    }

    pub fn is_identity(&self) -> bool {
        (self.step - 1.0).abs() < f64::EPSILON
    }

    pub fn process(&mut self, input: &[f32]) -> Vec<f32> {
        if self.is_identity() {
            return input.to_vec();
        }
        if self.step > 1.0 {
            self.downsample(input)
        } else {
            self.upsample(input)
        }
    }

    fn downsample(&mut self, input: &[f32]) -> Vec<f32> {
        let mut out = Vec::with_capacity((input.len() as f64 / self.step) as usize + 1);
        for sample in input {
            let mut start = 0.0f64;
            let mut remaining = 1.0f64;
            while remaining > 0.0 {
                let room = self.boundary - (start + self.acc_weight);
                let take = remaining.min(room.max(0.0));
                self.acc += *sample as f64 * take;
                self.acc_weight += take;
                remaining -= take;
                start += take;
                if self.acc_weight + 1e-9 >= self.boundary {
                    out.push((self.acc / self.acc_weight) as f32);
                    self.acc = 0.0;
                    self.acc_weight = 0.0;
                    self.boundary = self.step;
                    start = 0.0;
                    if remaining <= 1e-9 {
                        break;
                    }
                } else if take <= 0.0 {
                    break;
                }
            }
        }
        out
    }

    fn upsample(&mut self, input: &[f32]) -> Vec<f32> {
        self.carry.extend_from_slice(input);
        let mut out = Vec::with_capacity((input.len() as f64 / self.step) as usize + 2);
        loop {
            let index = self.position.floor() as isize;
            let frac = (self.position - index as f64) as f32;
            let (a, b) = if index < 0 {
                (self.previous, self.carry.first().copied())
            } else {
                let i = index as usize;
                match (self.carry.get(i), self.carry.get(i + 1)) {
                    (Some(a), Some(b)) => (*a, Some(*b)),
                    _ => break,
                }
            };
            let Some(b) = b else { break };
            out.push(a + (b - a) * frac);
            self.position += self.step;
        }
        let consumed = (self.position.floor() as isize).max(0) as usize;
        let consumed = consumed.min(self.carry.len());
        if consumed > 0 {
            self.previous = self.carry[consumed - 1];
            self.carry.drain(..consumed);
            self.position -= consumed as f64;
        }
        out
    }
}

pub struct Downmix {
    channels: usize,
    resampler: Resampler,
    pending: Vec<i16>,
}

impl Downmix {
    pub fn new(channels: u16, rate: u32) -> Self {
        Self {
            channels: channels.max(1) as usize,
            resampler: Resampler::new(rate, TARGET_RATE),
            pending: Vec::new(),
        }
    }

    pub fn push_f32(&mut self, data: &[f32]) -> Vec<Vec<i16>> {
        let mono: Vec<f32> = data
            .chunks(self.channels)
            .map(|frame| frame.iter().sum::<f32>() / frame.len() as f32)
            .collect();
        self.finish_chunk(&mono)
    }

    pub fn push_i16(&mut self, data: &[i16]) -> Vec<Vec<i16>> {
        let floats = i16_to_f32(data);
        self.push_f32(&floats)
    }

    fn finish_chunk(&mut self, mono: &[f32]) -> Vec<Vec<i16>> {
        let resampled = self.resampler.process(mono);
        self.pending.extend(f32_to_i16(&resampled));
        let mut frames = Vec::new();
        while self.pending.len() >= FRAME_SAMPLES {
            frames.push(self.pending.drain(..FRAME_SAMPLES).collect());
        }
        frames
    }
}

pub fn wav_bytes(samples: &[i16], rate: u32) -> Vec<u8> {
    let data_len = (samples.len() * 2) as u32;
    let mut out = Vec::with_capacity(44 + data_len as usize);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    out.extend_from_slice(&pcm_bytes(samples));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(rate: u32, hz: f32, seconds: f32) -> Vec<f32> {
        (0..(rate as f32 * seconds) as usize)
            .map(|i| (2.0 * std::f32::consts::PI * hz * i as f32 / rate as f32).sin() * 0.5)
            .collect()
    }

    #[test]
    fn converts_between_int_and_float() {
        let ints = [0i16, 16384, -16384, 32767];
        let back = f32_to_i16(&i16_to_f32(&ints));
        for (a, b) in ints.iter().zip(back) {
            assert!((*a as i32 - b as i32).abs() <= 1);
        }
        assert_eq!(f32_to_i16(&[2.0, -2.0]), vec![32767, -32767]);
    }

    #[test]
    fn rms_and_meter_behave() {
        assert_eq!(rms(&[]), 0.0);
        assert_eq!(rms(&[0; 100]), 0.0);
        let loud = vec![16384i16; 100];
        assert!((rms(&loud) - 0.5).abs() < 0.001);
        assert_eq!(meter(0.0), 0.0);
        assert!(meter(0.5) > meter(0.01));
        assert_eq!(meter(1.0), 1.0);
    }

    #[test]
    fn identity_resampler_passes_data_through() {
        let mut resampler = Resampler::new(16_000, 16_000);
        assert!(resampler.is_identity());
        assert_eq!(resampler.process(&[0.1, 0.2]), vec![0.1, 0.2]);
    }

    #[test]
    fn downsampling_48k_to_16k_keeps_length_and_tone() {
        let mut resampler = Resampler::new(48_000, 16_000);
        let input = sine(48_000, 440.0, 1.0);
        let mut out = Vec::new();
        for chunk in input.chunks(1000) {
            out.extend(resampler.process(chunk));
        }
        assert!((out.len() as i32 - 16_000).abs() <= 2);
        let level = rms_f32(&out);
        assert!((level - 0.3535).abs() < 0.03, "{level}");
    }

    #[test]
    fn downsampling_44100_to_16k_has_the_right_length() {
        let mut resampler = Resampler::new(44_100, 16_000);
        let input = sine(44_100, 300.0, 2.0);
        let out = resampler.process(&input);
        assert!((out.len() as i32 - 32_000).abs() <= 3);
    }

    #[test]
    fn upsampling_22k_to_48k_keeps_length_and_tone() {
        let mut resampler = Resampler::new(22_050, 48_000);
        let input = sine(22_050, 440.0, 1.0);
        let mut out = Vec::new();
        for chunk in input.chunks(777) {
            out.extend(resampler.process(chunk));
        }
        assert!((out.len() as i32 - 48_000).abs() <= 4, "{}", out.len());
        let level = rms_f32(&out);
        assert!((level - 0.3535).abs() < 0.03, "{level}");
    }

    #[test]
    fn chunked_and_whole_resampling_agree() {
        let input = sine(48_000, 220.0, 0.5);
        let mut whole = Resampler::new(48_000, 16_000);
        let a = whole.process(&input);
        let mut parts = Resampler::new(48_000, 16_000);
        let mut b = Vec::new();
        for chunk in input.chunks(333) {
            b.extend(parts.process(chunk));
        }
        assert_eq!(a.len(), b.len());
        for (x, y) in a.iter().zip(&b) {
            assert!((x - y).abs() < 1e-4);
        }
    }

    #[test]
    fn downmix_emits_fixed_frames_of_mono_16k() {
        let mut downmix = Downmix::new(2, 48_000);
        let mut frames = Vec::new();
        let stereo: Vec<f32> = sine(48_000, 440.0, 0.5)
            .iter()
            .flat_map(|s| [*s, *s])
            .collect();
        for chunk in stereo.chunks(960) {
            frames.extend(downmix.push_f32(chunk));
        }
        assert!(frames.iter().all(|f| f.len() == FRAME_SAMPLES));
        assert!((frames.len() as i32 - 25).abs() <= 1);
    }

    #[test]
    fn pcm_bytes_round_trip_and_wav_header() {
        let samples = [1i16, -2, 300, -32768];
        assert_eq!(pcm_from_bytes(&pcm_bytes(&samples)), samples);
        let wav = wav_bytes(&samples, 16_000);
        assert_eq!(&wav[0..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(wav.len(), 44 + 8);
        assert_eq!(
            u32::from_le_bytes([wav[24], wav[25], wav[26], wav[27]]),
            16_000
        );
    }
}
