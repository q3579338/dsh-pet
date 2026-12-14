import type { Pet } from '../../shared/types.ts';

/** 独立版对话面板只列出启用了桌面显示的宠物。 */
export function chatPetsForSurface(pets: Pet[], desktop: boolean): Pet[] {
  return desktop ? pets.filter((pet) => pet.display === 'both' || pet.display === 'desktop') : pets;
}

/** 多宠保留当前对象，目标不可用时选第一只可聊天的宠物。 */
export function chooseChatPetId(pets: readonly Pet[], currentId: string, desktop: boolean): string {
  const display = desktop ? 'desktop' : 'web';
  return (
    pets.find((pet) => pet.id === currentId)?.id ??
    pets.find((pet) => pet.display === 'both' || pet.display === display)?.id ??
    pets[0]?.id ??
    ''
  );
}
