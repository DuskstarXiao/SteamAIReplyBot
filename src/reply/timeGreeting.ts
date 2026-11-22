export type TimePeriod = 'morning' | 'noon' | 'afternoon' | 'evening';

export interface TimeGreetingOptions {
  nickname?: string | null;
  date?: Date;
  language?: string;
}

/**
 * Pure local time greeting generator based on local system time and visitor language.
 * Supports morning (05:00-10:59), noon (11:00-13:59), afternoon (14:00-17:59), evening (18:00-04:59).
 */
export class TimeGreeting {
  private static GREETING_VARIANTS: Record<TimePeriod, string[]> = {
    morning: ['早上好～', '早安～', '早上好！祝今天游戏顺风～'],
    noon: ['中午好～', '中午好呀～', '中午好！有空一起玩～'],
    afternoon: ['下午好～', '下午好！祝今天顺风局不断～'],
    evening: ['晚上好～', '晚上好！今晚玩点啥～', '晚上好！glhf～']
  };

  private static MULTILANG_GREETING_VARIANTS: Record<'en' | 'ja', Record<TimePeriod, string[]>> = {
    en: {
      morning: ['Morning! +rep glhf today', 'Good morning! Have fun in your games'],
      noon: ['Hey! +rep hope your games go well', 'Yo, good day! glhf'],
      afternoon: ['Good afternoon! +rep glhf', 'Hey there, have a chill afternoon!'],
      evening: ['Evening! +rep have fun tonight', 'Good evening, glhf in your matches!']
    },
    ja: {
      morning: ['おはようございます！今日も良いゲームを～', 'おはようです！+rep'],
      noon: ['こんにちは！+rep ありがとうございます～', 'こんにちは～今日も楽しく遊びましょう'],
      afternoon: ['こんにちは！良い午後を～ +rep', 'こんにちは！お時間あればまたぜひ'],
      evening: ['こんばんは！今夜も良いゲームを～', 'こんばんは！+rep お疲れさまです']
    }
  };

  /**
   * Determine time period from date:
   * 05:00–10:59 -> morning
   * 11:00–13:59 -> noon
   * 14:00–17:59 -> afternoon
   * 18:00–04:59 -> evening
   */
  public static getTimePeriod(date: Date = new Date()): TimePeriod {
    const hours = date.getHours();
    const minutes = date.getMinutes();
    const totalMinutes = hours * 60 + minutes;

    if (totalMinutes >= 300 && totalMinutes <= 659) {
      return 'morning';
    }
    if (totalMinutes >= 660 && totalMinutes <= 839) {
      return 'noon';
    }
    if (totalMinutes >= 840 && totalMinutes <= 1079) {
      return 'afternoon';
    }
    return 'evening';
  }

  /**
   * Get all greeting variants for a given period and language.
   */
  public static getVariants(period: TimePeriod, language: string = 'zh'): string[] {
    if (language === 'en' || language === 'ja') {
      return TimeGreeting.MULTILANG_GREETING_VARIANTS[language][period];
    }
    return TimeGreeting.GREETING_VARIANTS[period] || TimeGreeting.GREETING_VARIANTS.evening;
  }

  /**
   * Format a greeting with an optional nickname.
   * Defaults to Chinese comma when language is omitted to stay compatible with existing behavior.
   */
  public static format(greeting: string, nickname?: string | null, language: string = 'zh'): string {
    const cleanNick = (nickname || '').trim();
    if (cleanNick) {
      if (language === 'en') {
        return `${cleanNick}, ${greeting}`;
      }
      if (language === 'ja') {
        return `${cleanNick}さん、${greeting}`;
      }
      return `${cleanNick}，${greeting}`;
    }
    return greeting;
  }

  /**
   * Generate a natural greeting for the given date, optional nickname, and language.
   */
  public static generate(options: TimeGreetingOptions = {}): string {
    const date = options.date || new Date();
    const lang = options.language || 'zh';
    const period = TimeGreeting.getTimePeriod(date);
    const variants = TimeGreeting.getVariants(period, lang);
    const chosen = variants[Math.floor(Math.random() * variants.length)];
    return TimeGreeting.format(chosen, options.nickname, lang);
  }
}
