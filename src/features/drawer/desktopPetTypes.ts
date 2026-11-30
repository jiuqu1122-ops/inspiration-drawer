export type PetMotion = { url: string; frames: number; columns: number; fps: number };
export type DesktopPetStatus = { provider: string | null; label: string };
export type DesktopPet = DesktopPetStatus & { width: number; height: number; idle?: PetMotion; active?: PetMotion; tap?: PetMotion; drag?: PetMotion; typing?: PetMotion };

export const builtinDesktopPet: DesktopPet = {
  provider: null, label: '灵感灯', width: 112, height: 112,
};
