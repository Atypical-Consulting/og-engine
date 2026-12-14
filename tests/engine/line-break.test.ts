import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { registerFonts } from '../../src/engine/fonts';
import { breakTokens, needsScriptAwareBreaking, splitWithinToken } from '../../src/engine/line-break';
import { measureLines } from '../../src/engine/text-measure';

const __dirname = dirname(fileURLToPath(import.meta.url));

beforeAll(async () => {
  await registerFonts(join(__dirname, '..', '..', 'fonts'));
});

// ATY-99: these wrapped to a single line 2x over the wrap width before
// script-aware breaking, because a whitespace split sees one unbreakable token.
const SPACE_FREE = [
  {
    label: 'Japanese',
    text: 'オープングラフ画像を自動生成するための高速なAPIサービスです。ブラウザは不要で、約22ミリ秒でレンダリングします。',
    font: '400 48px Noto Sans JP',
  },
  {
    label: 'Chinese',
    text: '快速生成社交媒体预览图片的应用程序接口服务，无需浏览器，渲染时间约为二十二毫秒，支持多种格式和字体。',
    font: '400 48px Noto Sans SC',
  },
  {
    // ATY-209: Korean has no ICU word dictionary, so this whole run is a single
    // ICU word. It wraps only because measureLines splits inside an overlong
    // token. Spaced Korean is covered separately below.
    label: 'Korean without spaces',
    text: '서버사이드이미지생성브라우저없이빠른렌더링엔진입니다오픈그래프이미지를만듭니다',
    font: '400 48px Noto Sans KR',
  },
];
// Thai is segmented too, but no Thai font is bundled, so a wrap test for it
// would measure the fallback face rather than the breaking. See breakTokens.

describe('space-free script wrapping', () => {
  for (const { label, text, font } of SPACE_FREE) {
    it(`wraps ${label} onto multiple lines within the wrap width`, () => {
      const lines = measureLines(text, font, 1000);

      expect(lines.length).toBeGreaterThan(1);
      for (const line of lines) {
        expect(line.width).toBeLessThanOrEqual(1000);
      }
      expect(lines.map((l) => l.text).join('')).toBe(text);
    });
  }

  it('does not start a line with punctuation that may not open one', () => {
    const lines = measureLines(SPACE_FREE[0].text, SPACE_FREE[0].font, 1000);
    for (const line of lines) {
      expect(['、', '。', '」', '）']).not.toContain(line.text[0]);
    }
  });
});

describe('spaced Korean', () => {
  const SPACED_KO = '서버 사이드 이미지 생성 브라우저 없이 빠른 렌더링 엔진입니다';

  it('wraps on its spaces and keeps every word whole', () => {
    const lines = measureLines(SPACED_KO, '400 48px Noto Sans KR', 1000);

    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(line.width).toBeLessThanOrEqual(1000);
    }
    // Words survive the wrap: nothing was split inside a token, because no
    // single word is wider than the wrap width.
    for (const word of SPACED_KO.split(' ')) {
      expect(lines.some((l) => l.text.includes(word))).toBe(true);
    }
  });
});

describe('needsScriptAwareBreaking', () => {
  it('is false for Latin', () => {
    expect(needsScriptAwareBreaking('Hello world')).toBe(false);
  });

  it('is true for Han, Kana, Hangul, Thai and Han beyond the BMP', () => {
    expect(needsScriptAwareBreaking('汉字')).toBe(true);
    expect(needsScriptAwareBreaking('ひらがな')).toBe(true);
    expect(needsScriptAwareBreaking('한국어')).toBe(true);
    expect(needsScriptAwareBreaking('ㄱㄴㄷ')).toBe(true); // compatibility jamo
    expect(needsScriptAwareBreaking('ไทย')).toBe(true);
    expect(needsScriptAwareBreaking('\u{20000}')).toBe(true);
  });
});

describe('splitWithinToken', () => {
  it('splits a space-free Hangul run into syllables', () => {
    expect(splitWithinToken('렌더링엔진')).toEqual(['렌', '더', '링', '엔', '진']);
  });

  it('keeps punctuation that may not open a line glued to the piece before it', () => {
    expect(splitWithinToken('画像生成。')).toEqual(['画', '像', '生', '成。']);
  });

  it('reproduces its input', () => {
    const text = '서버사이드이미지생성';
    expect(splitWithinToken(text).join('')).toBe(text);
  });
});

describe('breakTokens', () => {
  it('keeps the whitespace path for Latin text', () => {
    expect(breakTokens('a  long   title')).toEqual([
      { text: 'a', sepBefore: ' ' },
      { text: 'long', sepBefore: ' ' },
      { text: 'title', sepBefore: ' ' },
    ]);
  });

  it('breaks between Japanese words and reproduces the input', () => {
    const tokens = breakTokens('高速な画像生成サービス');
    expect(tokens.length).toBeGreaterThan(1);
    expect(tokens.map((t) => t.sepBefore + t.text).join('')).toBe('高速な画像生成サービス');
  });

  it('glues a closing bracket to the token before it', () => {
    const tokens = breakTokens('画像（高速）を生成');
    expect(tokens.some((t) => t.text.startsWith('）'))).toBe(false);
    expect(tokens.some((t) => t.text.endsWith('（'))).toBe(false);
  });
});
