import type { SectorId, SectorMeta, ValuationModelType } from '../types/market';

export interface StockConfig {
  symbol: string;
  name: string;
  sector: SectorId;
  refPrice: number;
  totalCapitalLots: number; // 總發行股本（張），同時作為市值加權指數計算基準
  floatLots: number;        // 在外流通股數（張），決定盤口流動性深度與週轉率
  beta: number;
  baseOrderSize: number;    // 造市商單檔基準掛單張數（依流通股規模拉開差距）
  maxInventory: number;     // 造市商最大庫存上限
  instMaxLots: number;      // 外資法人最大單邊部位上限
  valuationModel: ValuationModelType;
  eps: number;
  bvps: number;
  minMultiple: number;      // 市場本益比／淨值比區間下緣
  fairMultiple: number;     // 基準中樞倍數
  maxMultiple: number;      // 市場本益比／淨值比區間上緣
  epsGrowthRate: number;
}

export const INDEX_SYMBOL = 'MKTIDX';
export const INDEX_NAME = '綜合指數';
export const INDEX_BASE_POINTS = 20_000;
export const SECTOR_INDEX_BASE_POINTS = 10_000;

export const FUTURES_SYMBOL = 'IDXF';
export const FUTURES_NAME = '指數期貨';
export const FUTURES_MULTIPLIER = 100;           // 一點 100 元
export const FUTURES_MARGIN_RATE = 0.10;         // 原始保證金固定為合約總價值 10%（10 倍槓桿）
export const FUTURES_MAINT_RATIO_OF_INIT = 0.30; // 剩餘保證金低於原始保證金 30%（即維持保證金率 3%）觸發斷頭
export const FUTURES_SETTLE_DAYS = 10;           // 每 10 個交易日結算一次

export const SECTORS: SectorMeta[] = [
  { id: 'SEMI', indexSymbol: 'IDX_SEMI', name: '半導體指數' },
  { id: 'AI_HW', indexSymbol: 'IDX_AI', name: 'AI硬體指數' },
  { id: 'IC_DESIGN', indexSymbol: 'IDX_IC', name: 'IC設計指數' },
  { id: 'FINANCE', indexSymbol: 'IDX_FIN', name: '金融保險指數' },
  { id: 'SHIPPING', indexSymbol: 'IDX_SHIP', name: '航運傳產指數' },
  { id: 'PHARMA', indexSymbol: 'IDX_MED', name: '生技醫療指數' },
];

export const DEFAULT_STOCKS: StockConfig[] = [
  {
    symbol: '1001',
    name: '晶圓加工製造',
    sector: 'SEMI',
    refPrice: 680,
    totalCapitalLots: 2_590_000,
    floatLots: 2_100_000,
    beta: 1.25,
    baseOrderSize: 550,
    maxInventory: 60_000,
    instMaxLots: 250_000,
    valuationModel: 'PE',
    eps: 34.0,
    bvps: 145.0,
    minMultiple: 16.5, // PE 16.5x ~ 25.5x（約 561 ~ 867 元波段區間）
    fairMultiple: 20.4,
    maxMultiple: 25.5,
    epsGrowthRate: 0.0025,
  },
  {
    symbol: '1002',
    name: '台灣金控',
    sector: 'FINANCE',
    refPrice: 72.5,
    totalCapitalLots: 1_300_000,
    floatLots: 950_000,
    beta: 0.72,
    baseOrderSize: 750,
    maxInventory: 80_000,
    instMaxLots: 300_000,
    valuationModel: 'PB',
    eps: 7.8,
    bvps: 53.0,
    minMultiple: 1.15, // PB 1.15x ~ 1.65x（約 61.0 ~ 87.5 元波段區間）
    fairMultiple: 1.38,
    maxMultiple: 1.65,
    epsGrowthRate: 0.001,
  },
  {
    symbol: '1003',
    name: '台灣海運',
    sector: 'SHIPPING',
    refPrice: 24.8,
    totalCapitalLots: 2_150_000,
    floatLots: 1_500_000,
    beta: 1.15,
    baseOrderSize: 950,
    maxInventory: 100_000,
    instMaxLots: 350_000,
    valuationModel: 'PE',
    eps: 4.1,
    bvps: 38.0,
    minMultiple: 4.4, // PE 4.4x ~ 8.2x（約 18.0 ~ 33.6 元景氣循環區間）
    fairMultiple: 5.9,
    maxMultiple: 8.2,
    epsGrowthRate: -0.001,
  },
  {
    symbol: '1004',
    name: '緯創智算',
    sector: 'AI_HW',
    refPrice: 148,
    totalCapitalLots: 290_000,
    floatLots: 220_000,
    beta: 1.35,
    baseOrderSize: 280,
    maxInventory: 25_000,
    instMaxLots: 80_000,
    valuationModel: 'PE',
    eps: 8.6,
    bvps: 45.0,
    minMultiple: 13.5, // PE 13.5x ~ 23.0x（約 116.0 ~ 198.0 元波段區間）
    fairMultiple: 17.5,
    maxMultiple: 23.0,
    epsGrowthRate: 0.003,
  },
  {
    symbol: '1005',
    name: '晶華藥科',
    sector: 'PHARMA',
    refPrice: 435,
    totalCapitalLots: 34_000,
    floatLots: 21_000,
    beta: 0.85,
    baseOrderSize: 25,
    maxInventory: 1_800,
    instMaxLots: 5_000,
    valuationModel: 'PE',
    eps: 16.8,
    bvps: 68.0,
    minMultiple: 18.0, // PE 18.0x ~ 36.0x（約 302.0 ~ 605.0 元高彈性區間）
    fairMultiple: 26.0,
    maxMultiple: 36.0,
    epsGrowthRate: 0.0028,
  },
  {
    symbol: '1006',
    name: '英偉創',
    sector: 'IC_DESIGN',
    refPrice: 1380,
    totalCapitalLots: 160_000,
    floatLots: 125_000,
    beta: 1.30,
    baseOrderSize: 95,
    maxInventory: 8_000,
    instMaxLots: 25_000,
    valuationModel: 'PE',
    eps: 74.5,
    bvps: 260.0,
    minMultiple: 14.5, // PE 14.5x ~ 24.5x（約 1080 ~ 1825 元千金股波段區間）
    fairMultiple: 18.5,
    maxMultiple: 24.5,
    epsGrowthRate: 0.002,
  },
  {
    symbol: '1007',
    name: '先進微影',
    sector: 'SEMI',
    refPrice: 215,
    totalCapitalLots: 950_000,
    floatLots: 720_000,
    beta: 1.15,
    baseOrderSize: 320,
    maxInventory: 35_000,
    instMaxLots: 130_000,
    valuationModel: 'PE',
    eps: 11.5,
    bvps: 62.0,
    minMultiple: 14.5,
    fairMultiple: 19.0,
    maxMultiple: 24.0,
    epsGrowthRate: 0.0022,
  },
  {
    symbol: '1008',
    name: '寶島產險',
    sector: 'FINANCE',
    refPrice: 42.8,
    totalCapitalLots: 1_600_000,
    floatLots: 1_250_000,
    beta: 0.7,
    baseOrderSize: 850,
    maxInventory: 85_000,
    instMaxLots: 300_000,
    valuationModel: 'PB',
    eps: 3.6,
    bvps: 31.0,
    minMultiple: 1.05,
    fairMultiple: 1.3,
    maxMultiple: 1.55,
    epsGrowthRate: 0.001,
  },
  {
    symbol: '1009',
    name: '寶島航空',
    sector: 'SHIPPING',
    refPrice: 27.6,
    totalCapitalLots: 1_450_000,
    floatLots: 1_100_000,
    beta: 1.2,
    baseOrderSize: 900,
    maxInventory: 95_000,
    instMaxLots: 320_000,
    valuationModel: 'PE',
    eps: 4.4,
    bvps: 26.0,
    minMultiple: 4.2,
    fairMultiple: 5.6,
    maxMultiple: 7.8,
    epsGrowthRate: -0.001,
  },
  {
    symbol: '1010',
    name: '太極散熱',
    sector: 'AI_HW',
    refPrice: 88.5,
    totalCapitalLots: 420_000,
    floatLots: 330_000,
    beta: 1.35,
    baseOrderSize: 380,
    maxInventory: 32_000,
    instMaxLots: 110_000,
    valuationModel: 'PE',
    eps: 5.8,
    bvps: 30.0,
    minMultiple: 13.0,
    fairMultiple: 17.5,
    maxMultiple: 23.0,
    epsGrowthRate: 0.003,
  },
  {
    symbol: '1011',
    name: '康華生醫',
    sector: 'PHARMA',
    refPrice: 156,
    totalCapitalLots: 120_000,
    floatLots: 88_000,
    beta: 0.95,
    baseOrderSize: 110,
    maxInventory: 5_500,
    instMaxLots: 22_000,
    valuationModel: 'PE',
    eps: 7.2,
    bvps: 48.0,
    minMultiple: 17.0,
    fairMultiple: 24.0,
    maxMultiple: 32.0,
    epsGrowthRate: 0.0025,
  },
  {
    symbol: '1012',
    name: '聯智微電',
    sector: 'IC_DESIGN',
    refPrice: 388,
    totalCapitalLots: 240_000,
    floatLots: 180_000,
    beta: 1.25,
    baseOrderSize: 160,
    maxInventory: 14_000,
    instMaxLots: 45_000,
    valuationModel: 'PE',
    eps: 20.5,
    bvps: 92.0,
    minMultiple: 15.0,
    fairMultiple: 19.5,
    maxMultiple: 25.0,
    epsGrowthRate: 0.0024,
  },
];