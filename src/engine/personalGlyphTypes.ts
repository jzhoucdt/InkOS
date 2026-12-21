export interface PersonalGlyphPoint {
  x: number;
  y: number;
  p: number;
}

export interface PersonalGlyphSample {
  id: string;
  paths: PersonalGlyphPoint[][];
  advanceWidth: number;
  slantDeg: number;
  createdAt: number;
  source: 'auto' | 'manual';
}

export type PersonalGlyphBankData = Record<string, PersonalGlyphSample[]>;
