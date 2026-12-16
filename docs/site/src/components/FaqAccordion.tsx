import { useState } from 'react';

interface FaqItem {
  question: string;
  answer: string;
}

const FAQS: FaqItem[] = [
  {
    question: 'How is this so fast?',
    answer: 'OG Engine measures text with Canvas metrics and draws straight to a bitmap, server-side — there is no browser in the path. No browser startup, no DOM layout, no paint cycle. Text layout takes about 0.1ms. A full render is 21.57ms median on an Apple M2, and PNG encoding is ~21ms of that — so the win over Puppeteer is the browser you never launch, not the encoder. Launching a fresh headless Chrome for every render costs 657.55ms for the same image on the same machine. Starting our own process from scratch is a separate cost we publish too: 349.28ms to a first image, against Puppeteer’s 696.99ms.',
  },
  {
    question: 'Does it handle non-Latin scripts?',
    answer:
      'Yes, but you have to name the font. Set style.font to the Noto family that covers your script — "Noto Sans JP" for Japanese, "Noto Sans SC" for Simplified Chinese, "Noto Sans KR" for Korean, and "Noto Sans Arabic" for Arabic, which includes right-to-left shaping — and the glyphs render correctly from the bundled fonts. They are not reachable from the "Outfit" default: @napi-rs/canvas does no implicit cross-family glyph fallback in the production container, so only the families actually named in a render’s font list can supply a glyph, and the CJK and Arabic Noto families are deliberately not in it. Leave style.font alone and non-Latin text comes back as missing-glyph boxes. Line breaking is not the problem: Japanese, Chinese, Thai, Lao, Khmer and Burmese titles wrap on real word boundaries, because OG Engine segments them with the ICU word segmenter built into the runtime and applies kinsoku shori, so a line never opens with closing punctuation. Korean wraps as well, by a different route: ICU ships no Hangul word dictionary, so a space-free Korean title is broken between syllables instead. Emoji work the opposite way round: a bundled emoji font sits in the fallback chain of every render, so emoji draw in full colour without you selecting anything, and "Noto Color Emoji" is deliberately not a value you can pass to style.font.',
  },
  {
    question: 'Can I validate text without generating an image?',
    answer: 'Yes. POST /validate checks if your text fits a layout — free, no authentication required, and it never consumes render quota. Like the render endpoints it is rate limited to 100 requests per minute per IP. Use it to catch overflow before rendering.',
  },
  {
    question: 'Is there a free plan?',
    answer: 'Yes. 500 renders/month, forever. No credit card, no expiration. Same engine, same speed, same quality as paid plans.',
  },
  {
    question: 'Can I self-host?',
    answer: 'Yes. OG Engine ships as an open-source Docker image. Run it on your own infrastructure with zero per-render cost.',
  },
  {
    question: 'What about custom templates?',
    answer: 'Scale plan (€99/mo) supports custom JSON templates. All plans get 13 built-in templates. A visual template builder is on the roadmap.',
  },
];

export default function FaqAccordion() {
  const [openIndex, setOpenIndex] = useState<number | null>(null);

  return (
    <div className="faq-accordion">
      {FAQS.map((faq, i) => {
        const isOpen = openIndex === i;
        return (
          <div key={i} className={`faq-item ${isOpen ? 'faq-item-open' : ''}`}>
            <button
              className="faq-question"
              onClick={() => setOpenIndex(isOpen ? null : i)}
              aria-expanded={isOpen}
            >
              <span>{faq.question}</span>
              <span className="faq-chevron" aria-hidden="true">{isOpen ? '−' : '+'}</span>
            </button>
            <div className="faq-answer" style={{ gridTemplateRows: isOpen ? '1fr' : '0fr' }}>
              <div className="faq-answer-inner">
                <p>{faq.answer}</p>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
