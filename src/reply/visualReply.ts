import { VisualExpressionDetector, VisualExpressionResult, VisualArtSubtype } from '../rules/visualExpressionDetector';

const pickRandom = <T>(arr: T[]): T => arr[Math.floor(Math.random() * arr.length)];

/**
 * Splits a string into true grapheme clusters so multi-codepoint emojis (❤️, 🕹️, ZWJ) stay intact.
 */
function extractEmojiGraphemes(text: string): string[] {
  const results: string[] = [];
  if (typeof Intl !== 'undefined' && typeof (Intl as any).Segmenter === 'function') {
    const seg = new (Intl as any).Segmenter('en', { granularity: 'grapheme' });
    for (const part of seg.segment(text)) {
      const g = String(part.segment || '');
      if (/\p{Extended_Pictographic}/u.test(g)) {
        results.push(g);
      }
    }
    return results;
  }
  return text.match(/\p{Extended_Pictographic}\uFE0F?/gu) || [];
}

/**
 * VisualReplyGenerator: Implements visual expression mirroring & dynamic imitation
 * for Steam comments without calling external AI.
 */
export class VisualReplyGenerator {
  public static generate(
    content: string,
    visualResult?: VisualExpressionResult,
    fallbackReply: string = ''
  ): string {
    const text = (content || '').trim();
    if (!text) return fallbackReply;

    try {
      const vr = visualResult || VisualExpressionDetector.detect(text);
      const subtype = vr.subtype;

      if (subtype === 'emoji_pixel_art' || subtype === 'emoji_art') {
        const mirroredEmoji = this.imitateEmojiPixelArt(text);
        if (mirroredEmoji) return mirroredEmoji;
      }

      if (
        subtype === 'ascii_art' ||
        subtype === 'block_art' ||
        subtype === 'box_drawing_art' ||
        subtype === 'braille_art' ||
        subtype === 'unicode_art' ||
        subtype === 'mixed_symbol_art'
      ) {
        const mirroredAscii = this.imitateAsciiArt(text, subtype);
        if (mirroredAscii) return mirroredAscii;
      }

      const pureEmojiReply = this.imitateSimpleEmoji(text);
      if (pureEmojiReply) {
        return pureEmojiReply;
      }

      if (subtype === 'large_kaomoji' || this.isKaomoji(text)) {
        const mirroredKaomoji = this.imitateKaomoji(text);
        if (mirroredKaomoji) return mirroredKaomoji;
      }

      return fallbackReply || pickRandom(['✨ (o´ω`o)ﾉ ✨', '(˶˃ ᵕ ˂˶) +rep ✨', 'ฅ^•ﻌ•^ฅ +rep']);
    } catch {
      return fallbackReply;
    }
  }

  private static imitateEmojiPixelArt(content: string): string | null {
    const emojiMatches = extractEmojiGraphemes(content);
    if (emojiMatches.length === 0) return null;

    const freqMap: Record<string, number> = {};
    for (const e of emojiMatches) {
      freqMap[e] = (freqMap[e] || 0) + 1;
    }

    const sortedEmojis = Object.keys(freqMap).sort((a, b) => freqMap[b] - freqMap[a]);
    const primary = sortedEmojis[0] || '🟦';
    const secondary = sortedEmojis.length > 1 ? sortedEmojis[1] : '⬜';

    const p = primary;
    const s = secondary;
    const templates = [
      [`${s}${p}${s}${p}${s}`, `${p}${p}${p}${p}${p}`, `${s}${p}${p}${p}${s}`, `${s}${s}${p}${s}${s}`].join('\n'),
      [`${s}${s}${p}${s}${s}`, `${s}${p}${p}${p}${s}`, `${p}${p}${s}${p}${p}`, `${s}${p}${p}${p}${s}`, `${s}${s}${p}${s}${s}`].join('\n')
    ];
    return pickRandom(templates);
  }

  private static imitateAsciiArt(content: string, subtype: VisualArtSubtype): string | null {
    if (subtype === 'braille_art' || /[\u2800-\u28FF]/.test(content)) {
      return pickRandom([
        ['⢀⡤⣄⡀⠀⠀⠀⠀⣀⣤⡀', '⢠⡏⠀⠈⠳⡄⢠⠞⠁⠀⢹⡄', '⠘⣇⠀⠀⠀⠹⠏⠀⠀⠀⢸⠃', '⠀⠘⢧⡀⠀⠀⠀⠀⠀⡴⠃⠀', '⠀⠀⠈⠙⠶⢤⣤⠶⠋⠀⠀⠀'].join('\n'),
        ['⠀⠀⠀⢠⡄⠀⠀⠀', '⠀⠀⢀⣸⣇⡀⠀⠀', '⠒⠚⠛⣿⣿⠛⠓⠒', '⠀⠀⠘⠛⣿⠃⠀⠀', '⠀⠀⠀⠠⠿⠄⠀⠀'].join('\n')
      ]);
    }

    if (subtype === 'block_art' || /[\u2580-\u259F]/.test(content)) {
      const hasShade = /[░▒▓]/.test(content);
      if (hasShade) {
        return ['░░██░░██░░', '░████████░', '░░██████░░', '░░░░██░░░░'].join('\n');
      }
      return ['▄▀▀▀▀▄', '█  ▄▄ █', '█ ▀▀▀ █', ' ▀▄▄▀ '].join('\n');
    }

    return pickRandom([
      ['  /\\_/\\  ', ' ( o.o ) ', '  > ^ <  '].join('\n'),
      [' (\\_/)', '( •_•)', '/ >🎮  +rep!'].join('\n')
    ]);
  }

  private static imitateSimpleEmoji(content: string): string | null {
    const raw = content.trim();
    const emojis = extractEmojiGraphemes(raw);
    if (emojis.length === 0 || emojis.length > 8) return null;

    const nonEmojiRemainder = raw.replace(/\p{Extended_Pictographic}|\p{Emoji_Component}|[\s\uFE00-\uFE0F\u200D]/gu, '');
    if (nonEmojiRemainder.length > 4) return null;

    const firstEmoji = emojis[0];

    if (/[🔥⚡💥🚀✨]/u.test(firstEmoji)) {
      return pickRandom(['⚡🔥✨💪', '🔥✨ +rep GG!', '🚀⚡🔥']);
    }
    if (/[❤️🧡💛💚💙💜🖤🤍🤎💖💗💓💞💕💌🥰😍]/u.test(firstEmoji)) {
      return pickRandom(['🥰💖✨', '❤️✨ +rep', '💖✨🤝']);
    }
    if (/[👍👏🤝🙌🫡👑💯⭐]/u.test(firstEmoji)) {
      return pickRandom(['🤝👑✨', '👍💯 +rep', '🫡✨🤝']);
    }
    if (/[😂🤣😄😁🎉🥳🍻]/u.test(firstEmoji)) {
      return pickRandom(['🍻🥳✨', '😄🎉 +rep', '🥳✨🎮']);
    }
    if (/[🎮🕹️😎🏆🎲🎯]/u.test(firstEmoji)) {
      return pickRandom(['🎮🏆 GG!', '🕹️✨ +rep glhf!', '🏆🔥 GGWP!']);
    }
    if (/[🤔🧐👀🌸🐱🐈]/u.test(firstEmoji)) {
      return pickRandom(['🌸 (o´ω`o)ﾉ', '🐱✨ +rep', '👀✨']);
    }

    return `${emojis.slice(0, 3).join('')} ✨`;
  }

  private static imitateKaomoji(content: string): string | null {
    if (/づ|♥|❤|◕|‿|｡/.test(content)) {
      return pickRandom(['(づ｡◕‿‿◕｡)づ ✨', '(˶˃ ᵕ ˂˶) +rep ✨']);
    }
    if (/[ﾉノฅ=ﾟヮﾟ]/.test(content)) {
      return pickRandom(['ฅ^•ﻌ•^ฅ +rep', '(・ω・)ノ +rep ✨']);
    }
    // Match genuine bow kaomoji instead of any bare 'm' or '_'
    if (/m\([^)]{1,8}\)m|m\s*[_＿]{2,}\s*m|\borz\b|🙇/i.test(content)) {
      return '( •̀ ω •́ )✧ +rep';
    }

    return pickRandom(['(˶˃ ᵕ ˂˶) ✨', '(・ω・)ノ +rep']);
  }

  private static isKaomoji(text: string): boolean {
    return /\([^\)]{1,15}\)|（[^）]{1,15}）|[◕•｡◕‿◕｡ωฅ=ﾟヮﾟ]|づ[^\s]+づ/.test(text);
  }
}
