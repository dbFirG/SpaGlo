use std::f32::consts::PI;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rodio::source::SeekError;
use rodio::{ChannelCount, Sample, SampleRate, Source};

pub const BANDS: [f32; 7] = [125.0, 250.0, 500.0, 1000.0, 2000.0, 4000.0, 8000.0];
const Q: f32 = 1.0;
const MAX_CHANNELS: usize = 8;
const REFRESH_EVERY: u32 = 256;

pub struct EqShared {
    version: AtomicU32,
    enabled: AtomicBool,
    gains: Mutex<[f32; 7]>,
}

impl EqShared {
    pub fn new() -> Arc<EqShared> {
        Arc::new(EqShared {
            version: AtomicU32::new(1),
            enabled: AtomicBool::new(false),
            gains: Mutex::new([0.0; 7]),
        })
    }

    pub fn set(&self, gains: &[f64], enabled: bool) {
        if let Ok(mut slot) = self.gains.lock() {
            for (index, value) in slot.iter_mut().enumerate() {
                *value = gains.get(index).copied().unwrap_or(0.0).clamp(-12.0, 12.0) as f32;
            }
        }
        self.enabled.store(enabled, Ordering::Relaxed);
        self.version.fetch_add(1, Ordering::Release);
    }
}

pub struct Equalizer<S: Source> {
    inner: S,
    shared: Arc<EqShared>,
    seen: u32,
    coefficients: [[f32; 5]; 7],
    active: [bool; 7],
    preamp: f32,
    any: bool,
    state: Vec<[[f32; 4]; 7]>,
    channel: usize,
    channels: usize,
    counter: u32,
}

impl<S: Source> Equalizer<S> {
    pub fn new(inner: S, shared: Arc<EqShared>) -> Equalizer<S> {
        let channels = (inner.channels().get() as usize).clamp(1, MAX_CHANNELS);
        let mut equalizer = Equalizer {
            inner,
            shared,
            seen: 0,
            coefficients: [[0.0; 5]; 7],
            active: [false; 7],
            preamp: 1.0,
            any: false,
            state: vec![[[0.0; 4]; 7]; channels],
            channel: 0,
            channels,
            counter: 0,
        };
        equalizer.refresh();
        equalizer
    }

    fn refresh(&mut self) {
        let version = self.shared.version.load(Ordering::Acquire);
        if version == self.seen {
            return;
        }
        self.seen = version;
        let gains = match self.shared.gains.lock() {
            Ok(slot) => *slot,
            Err(_) => [0.0; 7],
        };
        let enabled = self.shared.enabled.load(Ordering::Relaxed);
        let rate = self.inner.sample_rate().get() as f32;

        let mut peak = 0.0f32;
        for (index, gain) in gains.iter().enumerate() {
            let used = enabled && gain.abs() > 0.05;
            self.active[index] = used;
            if used {
                self.coefficients[index] = peaking(BANDS[index], *gain, rate);
                peak = peak.max(*gain);
            }
        }
        self.any = self.active.iter().any(|used| *used);
        self.preamp = 10f32.powf(-peak / 20.0);
    }
}

fn peaking(frequency: f32, gain_db: f32, rate: f32) -> [f32; 5] {
    let a = 10f32.powf(gain_db / 40.0);
    let w = 2.0 * PI * frequency / rate;
    let alpha = w.sin() / (2.0 * Q);
    let cos = w.cos();
    let b0 = 1.0 + alpha * a;
    let b1 = -2.0 * cos;
    let b2 = 1.0 - alpha * a;
    let a0 = 1.0 + alpha / a;
    let a1 = -2.0 * cos;
    let a2 = 1.0 - alpha / a;
    [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0]
}

impl<S: Source> Iterator for Equalizer<S> {
    type Item = Sample;

    fn next(&mut self) -> Option<Sample> {
        let sample = self.inner.next()?;
        self.counter = self.counter.wrapping_add(1);
        if self.counter % REFRESH_EVERY == 0 {
            self.refresh();
        }
        let channel = self.channel;
        self.channel = (self.channel + 1) % self.channels;
        if !self.any {
            return Some(sample);
        }

        let mut value = sample * self.preamp;
        let state = &mut self.state[channel];
        for band in 0..7 {
            if !self.active[band] {
                continue;
            }
            let c = &self.coefficients[band];
            let s = &mut state[band];
            let output = c[0] * value + c[1] * s[0] + c[2] * s[1] - c[3] * s[2] - c[4] * s[3];
            s[1] = s[0];
            s[0] = value;
            s[3] = s[2];
            s[2] = output;
            value = output;
        }
        Some(value)
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        self.inner.size_hint()
    }
}

impl<S: Source> Source for Equalizer<S> {
    fn current_span_len(&self) -> Option<usize> {
        self.inner.current_span_len()
    }

    fn channels(&self) -> ChannelCount {
        self.inner.channels()
    }

    fn sample_rate(&self) -> SampleRate {
        self.inner.sample_rate()
    }

    fn total_duration(&self) -> Option<Duration> {
        self.inner.total_duration()
    }

    fn try_seek(&mut self, pos: Duration) -> Result<(), SeekError> {
        for channel in self.state.iter_mut() {
            *channel = [[0.0; 4]; 7];
        }
        self.inner.try_seek(pos)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rodio::source::SineWave;

    fn level_of(frequency: f32, gains: &[f64]) -> f32 {
        let shared = EqShared::new();
        shared.set(gains, true);
        let source = Equalizer::new(SineWave::new(frequency).take_duration(Duration::from_millis(400)), shared);
        let samples: Vec<f32> = source.collect();
        let tail = &samples[samples.len() / 2..];
        tail.iter().fold(0.0f32, |peak, value| peak.max(value.abs()))
    }

    #[test]
    fn flat_gains_do_not_change_the_signal() {
        let level = level_of(1000.0, &[0.0; 7]);
        assert!((level - 1.0).abs() < 0.05, "уровень {level}");
    }

    #[test]
    fn boost_raises_the_band_relative_to_the_rest() {
        let gains = [0.0, 0.0, 0.0, 6.0, 0.0, 0.0, 0.0];
        let boosted = level_of(1000.0, &gains);
        let untouched = level_of(125.0, &gains);
        assert!(boosted / untouched > 1.7, "{boosted} против {untouched}");
    }

    #[test]
    fn cut_lowers_the_band() {
        let cut = level_of(4000.0, &[0.0, 0.0, 0.0, 0.0, 0.0, -6.0, 0.0]);
        assert!(cut < 0.6, "уровень {cut}");
    }
}
