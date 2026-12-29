use regex::Regex;
use std::sync::OnceLock;

#[derive(Debug, Clone)]
pub struct FlushedPhrase {
    pub phrase: String,
    pub language: String,
    pub onset_wall_ms: Option<f64>,
    pub speaker: Option<String>,
}

fn is_sentence_end(c: char) -> bool {
    matches!(c, '.' | '!' | '?' | '。' | '！' | '？')
}

fn is_clause_punct(c: char) -> bool {
    matches!(
        c,
        '.' | '!' | '?' | '。' | '！' | '？' | ',' | '，' | '、' | ';' | '；' | ':' | '：'
    )
}

fn is_trailing_punct(c: char) -> bool {
    matches!(c, '.' | '!' | '?' | '。' | '！' | '？' | '"' | '\'' | '”' | '’' | '»' | '）' | ')')
}

fn en_filler_token(word_lower: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"^(?:u+h+(?:-?u+h+)?|u+h*m+|e+r+m+|a+h+|e+h+|h+m+|u+g+h+)$").unwrap()
    });
    re.is_match(word_lower)
}

fn is_abbreviation_tail(s: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| {
        Regex::new(r"(?i)\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|Fig|No|Vol|Inc|Ltd|Co)\.$")
            .unwrap()
    });
    re.is_match(s)
}

pub fn strip_filler_words(text: &str, language: &str) -> String {
    if text.is_empty() {
        return String::new();
    }
    let base_lang = language.to_lowercase();
    let base_lang = base_lang.split('-').next().unwrap_or("");
    let mut cleaned = text.to_string();

    if base_lang.is_empty() || base_lang == "en" {
        let mut kept: Vec<String> = Vec::new();
        for tok in cleaned.split_whitespace() {
            let trimmed_punct = tok.trim_matches(|c: char| {
                matches!(c, ',' | ';' | ':' | '.' | '!' | '?' | '-' | '—' | '–' | '"' | '\'' | '“' | '”' | '‘' | '’' | '…' | '(' | ')')
            });
            let lower = trimmed_punct.to_lowercase();
            let is_er_with_pause = (trimmed_punct == "er" || trimmed_punct == "Er")
                && tok.ends_with(|c: char| matches!(c, ',' | ';' | ':' | '-' | '…'));
            let is_protected = lower == "uh-huh" || lower == "uh-oh" || lower == "mhm";
            if !is_protected && (is_er_with_pause || en_filler_token(&lower)) {
                continue;
            }
            kept.push(tok.to_string());
        }
        cleaned = kept.join(" ");
    }

    if base_lang.is_empty() || base_lang == "zh" || base_lang == "cmn" || base_lang == "yue" {
        static ZH_RE: OnceLock<Regex> = OnceLock::new();
        let re = ZH_RE.get_or_init(|| {
            Regex::new(r"(?:^|[，,、。！？!?;；:：\s])(?:[呃额唔唉哎诶啊哦呐]+)(?:$|[，,、。！？!?;；:：…\s])+")
                .unwrap()
        });
        cleaned = re.replace_all(&cleaned, " ").into_owned();
    }

    static MULTI_SPACE: OnceLock<Regex> = OnceLock::new();
    let ms = MULTI_SPACE.get_or_init(|| Regex::new(r"\s{2,}").unwrap());
    static SPACE_PUNCT: OnceLock<Regex> = OnceLock::new();
    let sp = SPACE_PUNCT.get_or_init(|| Regex::new(r"\s+([.,!?;:，。！？；：、])").unwrap());
    static LEAD_PUNCT: OnceLock<Regex> = OnceLock::new();
    let lp = LEAD_PUNCT.get_or_init(|| Regex::new(r"^[\s,;:，、…\-–—]+").unwrap());

    cleaned = sp.replace_all(&cleaned, "$1").into_owned();
    cleaned = lp.replace_all(&cleaned, "").into_owned();
    cleaned = ms.replace_all(&cleaned, " ").trim().to_string();

    if !cleaned.chars().any(|c| c.is_alphanumeric()) {
        return String::new();
    }

    // Re-capitalize sentence start if original started uppercase
    if text.trim().chars().next().is_some_and(|c| c.is_ascii_uppercase()) {
        let mut chars = cleaned.chars();
        if let Some(first) = chars.next() {
            if first.is_ascii_lowercase() {
                cleaned = format!("{}{}", first.to_ascii_uppercase(), chars.as_str());
            }
        }
    }

    cleaned
}

fn is_non_spaced_language(lang: &str, text: &str) -> bool {
    let base = lang.to_lowercase();
    let base = base.split('-').next().unwrap_or("");
    if matches!(base, "zh" | "ja" | "cmn" | "yue" | "th") {
        return true;
    }
    let non_ws = text.chars().filter(|c| !c.is_whitespace()).count();
    if non_ws == 0 {
        return false;
    }
    let cjk = text
        .chars()
        .filter(|&c| {
            ('\u{3040}'..='\u{30ff}').contains(&c)
                || ('\u{3400}'..='\u{4dbf}').contains(&c)
                || ('\u{4e00}'..='\u{9fff}').contains(&c)
                || ('\u{f900}'..='\u{faff}').contains(&c)
        })
        .count();
    (cjk as f64) >= (non_ws as f64) * 0.3
}

fn count_words(text: &str) -> usize {
    text.split_whitespace().count()
}

pub struct SmartPhraseBuffer {
    max_words: usize,
    max_cjk_chars: usize,
    min_clause_words: usize,
    min_clause_cjk_chars: usize,
    buffer: String,
    buffer_onset_wall_ms: Option<f64>,
    active_language: String,
    active_speaker: Option<String>,
    last_flushed_norm: String,
    last_flushed_at_ms: i64,
}

impl SmartPhraseBuffer {
    pub fn new_soniox_tts() -> Self {
        Self {
            max_words: 8,
            max_cjk_chars: 24,
            min_clause_words: 4,
            min_clause_cjk_chars: 10,
            buffer: String::new(),
            buffer_onset_wall_ms: None,
            active_language: "en".to_string(),
            active_speaker: None,
            last_flushed_norm: String::new(),
            last_flushed_at_ms: 0,
        }
    }

    pub fn has_buffered_text(&self) -> bool {
        !self.buffer.trim().is_empty()
    }

    pub fn push(
        &mut self,
        chunk: &str,
        language: &str,
        onset_wall_ms: Option<f64>,
        speaker: Option<&str>,
    ) -> Vec<FlushedPhrase> {
        let mut out = Vec::new();
        if chunk.is_empty() {
            return out;
        }

        let speaker_switched = speaker.is_some()
            && self.active_speaker.is_some()
            && speaker != self.active_speaker.as_deref();
        if !self.buffer.trim().is_empty() && (language != self.active_language || speaker_switched) {
            if let Some(p) = self.flush_now() {
                out.push(p);
            }
        }

        self.active_language = language.to_string();
        if let Some(sp) = speaker {
            self.active_speaker = Some(sp.to_string());
        }
        if self.buffer_onset_wall_ms.is_none() && onset_wall_ms.is_some() {
            self.buffer_onset_wall_ms = onset_wall_ms;
        }
        self.buffer.push_str(chunk);

        // 1. Flush at sentence boundaries & substantial mid-sentence clauses
        let mut search_from = 0usize;
        while search_from < self.buffer.len() {
            let slice = &self.buffer[search_from..];
            let Some((rel_idx, punct_char)) =
                slice.char_indices().find(|&(_, c)| is_clause_punct(c))
            else {
                break;
            };
            let punct_pos = search_from + rel_idx;
            let mut split_at = punct_pos + punct_char.len_utf8();
            while split_at < self.buffer.len() {
                let next_c = self.buffer[split_at..].chars().next().unwrap();
                if is_trailing_punct(next_c) {
                    split_at += next_c.len_utf8();
                } else {
                    break;
                }
            }

            let prev_char = self.buffer[..punct_pos].chars().next_back();
            let next_char = self.buffer[split_at..].chars().next();

            if matches!(punct_char, '.' | ',' | ':')
                && prev_char.is_some_and(|c| c.is_ascii_digit())
                && next_char.is_some_and(|c| c.is_ascii_digit())
            {
                search_from = split_at;
                continue;
            }
            if punct_char == '.'
                && prev_char.is_some_and(|c| c.is_ascii_alphanumeric())
                && next_char.is_some_and(|c| c.is_ascii_alphanumeric())
            {
                search_from = split_at;
                continue;
            }

            let raw_phrase = self.buffer[..split_at].trim();
            if punct_char == '.' && is_abbreviation_tail(raw_phrase) {
                search_from = split_at;
                continue;
            }

            let cleaned = strip_filler_words(raw_phrase, &self.active_language);
            let sentence_end = is_sentence_end(punct_char);

            if cleaned.is_empty() {
                self.buffer = self.buffer[split_at..].to_string();
                self.buffer_onset_wall_ms = None;
                search_from = 0;
                continue;
            }

            if !sentence_end {
                let cjk = is_non_spaced_language(&self.active_language, &cleaned);
                let char_len = cleaned
                    .chars()
                    .filter(|c| !c.is_whitespace() && !is_clause_punct(*c))
                    .count();
                let too_short = if cjk {
                    char_len < self.min_clause_cjk_chars
                } else {
                    count_words(&cleaned) < self.min_clause_words
                };
                if too_short {
                    search_from = split_at;
                    continue;
                }
            }

            self.buffer = self.buffer[split_at..].to_string();
            let phrase_onset = self.buffer_onset_wall_ms.take();
            let phrase_speaker = self.active_speaker.clone();
            if self.buffer.trim().is_empty() {
                self.active_speaker = None;
            }
            search_from = 0;
            if let Some(emitted) =
                self.make_deduped_phrase(cleaned, phrase_onset, phrase_speaker)
            {
                out.push(emitted);
            }
        }

        let trimmed = self.buffer.trim().to_string();
        if trimmed.is_empty() {
            self.buffer.clear();
            self.buffer_onset_wall_ms = None;
            return out;
        }

        // 2. Word / CJK cap without splitting spaced words mid-token
        let cjk = is_non_spaced_language(&self.active_language, &trimmed);
        if cjk {
            if trimmed.chars().count() >= self.max_cjk_chars {
                if let Some(p) = self.flush_now() {
                    out.push(p);
                }
            }
        } else {
            let word_count = count_words(&trimmed);
            let ends_with_space = self.buffer.chars().last().is_some_and(|c| c.is_whitespace());
            if word_count >= self.max_words && ends_with_space {
                if let Some(p) = self.flush_now() {
                    out.push(p);
                }
            } else if word_count > self.max_words {
                if let Some(last_ws) = self.buffer.trim_end().rfind(char::is_whitespace) {
                    let complete_part = self.buffer[..last_ws].trim().to_string();
                    let remainder = self.buffer[last_ws..].trim_start().to_string();
                    let cleaned = strip_filler_words(&complete_part, &self.active_language);
                    let phrase_onset = self.buffer_onset_wall_ms;
                    self.buffer = remainder;
                    self.buffer_onset_wall_ms = onset_wall_ms;
                    if !cleaned.is_empty() {
                        if let Some(emitted) =
                            self.make_deduped_phrase(cleaned, phrase_onset, self.active_speaker.clone())
                        {
                            out.push(emitted);
                        }
                    }
                }
            }
        }

        out
    }

    pub fn flush_now(&mut self) -> Option<FlushedPhrase> {
        let phrase = strip_filler_words(self.buffer.trim(), &self.active_language);
        let onset = self.buffer_onset_wall_ms.take();
        let speaker = self.active_speaker.take();
        self.buffer.clear();
        if phrase.is_empty() {
            return None;
        }
        self.make_deduped_phrase(phrase, onset, speaker)
    }

    pub fn clear(&mut self) {
        self.buffer.clear();
        self.buffer_onset_wall_ms = None;
        self.active_speaker = None;
        self.last_flushed_norm.clear();
        self.last_flushed_at_ms = 0;
    }

    fn make_deduped_phrase(
        &mut self,
        phrase: String,
        onset_wall_ms: Option<f64>,
        speaker: Option<String>,
    ) -> Option<FlushedPhrase> {
        let now = chrono::Utc::now().timestamp_millis();
        let norm: String = phrase
            .to_lowercase()
            .chars()
            .map(|c| if c.is_alphanumeric() { c } else { ' ' })
            .collect::<String>()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");

        let cjk = is_non_spaced_language(&self.active_language, &norm);
        let substantive = if cjk {
            norm.chars().filter(|c| !c.is_whitespace()).count() >= 8
        } else {
            count_words(&norm) >= 4
        };
        let dedup_key = format!("{}:{}", speaker.as_deref().unwrap_or(""), norm);
        if substantive && dedup_key == self.last_flushed_norm && now - self.last_flushed_at_ms <= 4000
        {
            return None;
        }
        self.last_flushed_norm = dedup_key;
        self.last_flushed_at_ms = now;
        Some(FlushedPhrase {
            phrase,
            language: self.active_language.clone(),
            onset_wall_ms,
            speaker,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_fillers_and_preserves_decimals_and_abbreviations() {
        assert_eq!(strip_filler_words("Uh, hello world!", "en"), "Hello world!");
        assert_eq!(strip_filler_words("uh, um...", "en"), "");

        let mut buf = SmartPhraseBuffer::new_soniox_tts();
        let r1 = buf.push("Dr. Smith scored 3.6 points.", "en", Some(1000.0), Some("1"));
        assert_eq!(r1.len(), 1);
        assert_eq!(r1[0].phrase, "Dr. Smith scored 3.6 points.");
    }

    #[test]
    fn never_splits_words_mid_token() {
        let mut buf = SmartPhraseBuffer::new_soniox_tts();
        let r = buf.push("one two three four five six seven eight nine", "en", None, None);
        assert_eq!(r.len(), 1);
        assert_eq!(r[0].phrase, "one two three four five six seven eight");
        let tail = buf.flush_now().unwrap();
        assert_eq!(tail.phrase, "nine");
    }
}
