export const WARDROBE = [
  { id: 'original', name: '原版女仆装' },
  { id: 'midnight', name: '午夜小黑裙' },
  { id: 'cafe', name: '焦糖咖啡馆' },
  { id: 'moon', name: '月鲸睡衣' },
] as const;

export type PetOutfit = (typeof WARDROBE)[number]['id'];

export function isPetOutfit(value: unknown): value is PetOutfit {
  return WARDROBE.some(({ id }) => id === value);
}

/** These three packs ship with the app. Other packs stay independent. */
export function hasBundledPlayback(root: string): boolean {
  return root === 'maixiaowen' || root === 'yellow-chick' || root === 'dalmatian';
}

export function animationOutfitQuery(root: string, outfit: unknown): string {
  if (hasBundledPlayback(root)) return '?rev=7';
  if (root !== 'main' || !isPetOutfit(outfit) || outfit === 'original') return '';
  return '?outfit=' + outfit + '&rev=7';
}
