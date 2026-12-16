import type { SubCommand } from '../types.js';
import { restoreSessionFromInteractionTopic } from './sessionTopic.js';

export const stopCommand: SubCommand = {
  name: 'stop',
  build: (sub) => sub.setName('stop').setDescription('진행 중 응답 중단'),
  async handle(interaction, ctx) {
    restoreSessionFromInteractionTopic(interaction, ctx);
    const { interrupted, dropped } = await ctx.sessions.stop(interaction.channelId);
    if (interrupted || dropped > 0) {
      const parts = [interrupted ? '⏹ 응답을 중단했습니다.' : null, dropped > 0 ? `대기 중이던 메시지 ${dropped}개를 취소했습니다.` : null];
      await interaction.reply({ content: `${parts.filter(Boolean).join(' ')} 대화는 이어집니다.`, ephemeral: true });
    } else {
      await interaction.reply({ content: '진행 중인 응답이 없습니다.', ephemeral: true });
    }
  },
};
