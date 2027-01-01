import {
  DESKTOP_TUTORIAL_TEXT,
  MOBILE_TUTORIAL_TEXT,
  splitTutorialBlocks,
} from './tutorialContent';

// Approved fixture: issue #519 quotation, independent copy.
const ISSUE_QUOTE =
  '遊戲目標 輪流發起、加入開源專案，遊戲結束時影響力最高者獲勝。翻到最後一張事件「是芥末日」，那一輪結束就結束遊戲。 ① 事件卡每回合開始時翻一張，效果整輪有效。 [說明時機]每回合開始，顯示事件卡時 ② 專案區：上排「你的專案」、下排「他人的專案」，場上最多 8 張。每條進度條是一種職業的貢獻（例如 3/4），全部填滿專案就算完成，會移到「已完成專案」。 ③ AP 與行動：每回合 4 個 AP。 按鈕上的 COST＝花幾個 AP，下方圓點＝本回合剩餘使用次數 • 發起專案（cost 2）：打出手牌，立即 +2 影響力 • 加入專案（cost 1）：把人力放進需要該職業的專案 • 貢獻自己的專案（cost 1）：最多 +4 貢獻 • 貢獻他人的專案（cost 1）：最多 +5 貢獻 選錯可按「取消行動」，做完按「結束我的回合」。 ④ 你的專案卡：你的專案卡（最多 2 張）。 ⭐＝複雜度；卡上列出需要的職業，以及各需要多少貢獻。 ⑤人力市場：房間內所有玩家共用人力卡，用 ‹ › 翻看。不滿意可按「換人力」（cost 1，+1 影響力）。 ⑥ 影響力排行：專案完成時，每位參與者依自己投入的貢獻得到等量影響力；發起人再 +2，最後補滿的人再 +2。 ⑦ 遊戲歷程：記錄每個行動（可滾動查看 8 玩家順序：玩家頭像是出手順序。';

describe('tutorialContent (#519)', () => {
  it('desktop text equals the issue quotation exactly, with no ⑧ title', () => {
    expect(DESKTOP_TUTORIAL_TEXT).toBe(ISSUE_QUOTE);
    expect(DESKTOP_TUTORIAL_TEXT).not.toContain('⑧');
  });

  it('mobile differs only by the single swipe replacement', () => {
    expect(MOBILE_TUTORIAL_TEXT).not.toBe(DESKTOP_TUTORIAL_TEXT);
    expect(MOBILE_TUTORIAL_TEXT.replace('以橫向滑動查看', '用 ‹ › 翻看')).toBe(DESKTOP_TUTORIAL_TEXT);
    expect(MOBILE_TUTORIAL_TEXT).not.toContain('‹');
  });

  it('block splitting is a lossless partition', () => {
    for (const text of [DESKTOP_TUTORIAL_TEXT, MOBILE_TUTORIAL_TEXT]) {
      const blocks = splitTutorialBlocks(text);
      expect(blocks.length).toBeGreaterThan(5);
      expect(blocks.join('')).toBe(text);
    }
  });
});
