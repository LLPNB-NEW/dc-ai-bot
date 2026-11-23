import type { ChannelKey, ConversationSummary, SummaryOutcome, TurnContext, TurnResult } from '../../core/types';

/**
 * M2 的 ChatService 在结构上满足此接口；这里只声明本层真正用到的方法，
 * 以免 Discord 层反向依赖 src/core/chat/**（architecture §16.3）。
 */
export interface ChatEvents {
  onProgress?: (partialText: string) => void | Promise<void>;
}

export interface ChatRunner {
  run(ctx: TurnContext, events?: ChatEvents): Promise<TurnResult>;
  /** 后台「重新总结」与自动摘要共用；Discord 斜杠命令已不再暴露这个入口 */
  summarize(key: ChannelKey): Promise<SummaryOutcome | null>;
  getSummary(key: ChannelKey): Promise<ConversationSummary | null>;
}
