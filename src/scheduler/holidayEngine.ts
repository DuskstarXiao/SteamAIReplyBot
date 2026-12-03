import { InteractionUsersRepository } from '../db/repositories/interactionUsers';
import { HolidayRepository } from '../db/repositories/holiday';
import { BotConfig } from '../config/schema';
import { getZonedDateKey, getZonedDateParts } from '../utils/time';

export interface HolidayDefinition {
  id: string;
  name: string;
  month: number; // 1-12
  day: number;   // 1-31
  messages: { [lang: string]: string[] };
}

// Accurate Gregorian calendar dates for Lunar New Year (Spring Festival), 2025–2035
const LUNAR_NEW_YEAR_DATES: Record<number, { month: number; day: number }> = {
  2025: { month: 1, day: 29 },
  2026: { month: 2, day: 17 },
  2027: { month: 2, day: 6 },
  2028: { month: 1, day: 26 },
  2029: { month: 2, day: 13 },
  2030: { month: 2, day: 3 },
  2031: { month: 1, day: 23 },
  2032: { month: 2, day: 11 },
  2033: { month: 1, day: 31 },
  2034: { month: 2, day: 19 },
  2035: { month: 2, day: 8 }
};

export class HolidayEngine {
  private static FIXED_HOLIDAYS: HolidayDefinition[] = [
    {
      id: 'new_year',
      name: '元旦 / New Year',
      month: 1,
      day: 1,
      messages: {
        zh: ['🎉 新年快乐！新的一年祝你游戏把把大吉大利，生活顺心顺意！', '✨ 新年快乐！感谢过去相遇，新的一年天天开心！'],
        en: ['🎉 Happy New Year! Wishing you victory and great fun in your games this year!', '✨ Happy New Year! Hope this year brings you joy and lots of achievements!'],
        ja: ['🎉 あけましておめでとうございます！今年も楽しくゲームしましょうね！', '✨ 新年おめでとうございます！良い一年になりますように！']
      }
    },
    {
      id: 'christmas',
      name: '圣诞节 / Christmas',
      month: 12,
      day: 25,
      messages: {
        zh: ['🎄 圣诞快乐！愿你度过一个温馨愉快的冬日假期～', '❄️ 圣诞快乐！祝你收获满满的快乐和欧气！'],
        en: ['🎄 Merry Christmas! Wishing you a warm and joyful holiday season! ❄️', '🎁 Merry Christmas! Hope Santa brings you all the games on your wishlist!'],
        ja: ['🎄 メリークリスマス！素敵なホリデーシーズンをお過ごしください！❄️']
      }
    }
  ];

  private static LUNAR_NEW_YEAR_MESSAGES: { [lang: string]: string[] } = {
    zh: ['🧧 新春快乐！祝你新的一年欧气爆棚、箱箱出金、天天好心情！', '🏮 祝你和家人新春大吉，万事如意，游戏把把顺风！'],
    en: ['🧧 Happy Lunar New Year! Wishing you good luck, health, and great games!'],
    ja: ['🧧 春節おめでとうございます！幸運に満ちた一年になりますように！']
  };

  constructor(
    private interactionRepo: InteractionUsersRepository,
    private holidayRepo: HolidayRepository,
    private config: BotConfig
  ) {}

  public getTodayHoliday(nowDate: Date = new Date()): HolidayDefinition | null {
    const parts = getZonedDateParts(nowDate, this.config.TIMEZONE);
    const fixed = HolidayEngine.FIXED_HOLIDAYS.find((h) => h.month === parts.month && h.day === parts.day);
    if (fixed) {
      // Year-scoped holiday_id so annual holidays trigger every year cleanly
      return { ...fixed, id: `${parts.year}_${fixed.id}` };
    }
    const lny = LUNAR_NEW_YEAR_DATES[parts.year];
    if (lny && lny.month === parts.month && lny.day === parts.day) {
      return {
        id: `${parts.year}_lunar_new_year`,
        name: '春节 / Spring Festival',
        month: lny.month,
        day: lny.day,
        messages: HolidayEngine.LUNAR_NEW_YEAR_MESSAGES
      };
    }
    return null;
  }

  public isWithinSendWindow(nowDate: Date = new Date()): boolean {
    const parts = getZonedDateParts(nowDate, this.config.TIMEZONE);
    const currentMinutes = parts.hour * 60 + parts.minute;

    const [startH, startM] = this.config.HOLIDAY_SEND_START.split(':').map(Number);
    const [endH, endM] = this.config.HOLIDAY_SEND_END.split(':').map(Number);

    const startMinutes = startH * 60 + (startM || 0);
    const endMinutes = endH * 60 + (endM || 0);

    return currentMinutes >= startMinutes && currentMinutes <= endMinutes;
  }

  public planHolidayGreetingsForToday(nowDate: Date = new Date()): number {
    const holiday = this.getTodayHoliday(nowDate);
    if (!holiday) return 0;

    const todayStr = getZonedDateKey(this.config.TIMEZONE, nowDate);
    // Count BOTH already-sent AND already-scheduled messages today so repeated cycles never overshoot daily quota
    const alreadyReservedToday =
      typeof this.holidayRepo.getCountReservedOrSentToday === 'function'
        ? this.holidayRepo.getCountReservedOrSentToday(todayStr)
        : this.holidayRepo.getCountSentToday(todayStr);
    const remainingQuota = this.config.MAX_HOLIDAY_MESSAGES_PER_DAY - alreadyReservedToday;
    if (remainingQuota <= 0) return 0;

    const activeCutoffIso = new Date(
      nowDate.getTime() - this.config.HOLIDAY_ACTIVE_DAYS * 24 * 60 * 60 * 1000
    ).toISOString();

    const candidates = this.interactionRepo.getEligibleHolidayUsers(activeCutoffIso, Math.max(20, remainingQuota * 2));
    let scheduledCount = 0;

    const parts = getZonedDateParts(nowDate, this.config.TIMEZONE);
    const currentMinutes = parts.hour * 60 + parts.minute;
    const [startH, startM] = this.config.HOLIDAY_SEND_START.split(':').map(Number);
    const [endH, endM] = this.config.HOLIDAY_SEND_END.split(':').map(Number);
    const startMinutes = startH * 60 + (startM || 0);
    const endMinutes = endH * 60 + (endM || 0);

    const delayToStartMs = Math.max(0, (startMinutes - currentMinutes) * 60 * 1000);
    const delayToEndMs = Math.max(delayToStartMs + 1000, (endMinutes - currentMinutes) * 60 * 1000);
    const windowSpanMs = Math.max(1000, delayToEndMs - delayToStartMs);

    for (const user of candidates) {
      if (scheduledCount >= remainingQuota) break;

      const existing = this.holidayRepo.findExisting(holiday.id, user.steam_id);
      if (existing) continue;

      const lang = user.language || this.config.DEFAULT_LANGUAGE || 'zh';
      const msgList = holiday.messages[lang] || holiday.messages['zh'] || holiday.messages['en'];
      const chosenMsg = msgList[Math.floor(Math.random() * msgList.length)];

      const randomOffset = Math.floor(Math.random() * windowSpanMs);
      const scheduledAt = new Date(nowDate.getTime() + delayToStartMs + randomOffset).toISOString();

      this.holidayRepo.insert({
        holiday_id: holiday.id,
        steam_id: user.steam_id,
        profile_url: user.profile_url,
        message: chosenMsg,
        status: 'scheduled',
        scheduled_at: scheduledAt,
        created_at: new Date().toISOString()
      });

      scheduledCount++;
    }

    return scheduledCount;
  }
}
