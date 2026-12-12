import type { SectorId } from '../types/market';

export type MacroRateType =
  | 'HIKE_1'
  | 'HIKE_2'
  | 'HIKE_3'
  | 'HOLD'
  | 'CUT_1'
  | 'CUT_2'
  | 'CUT_3';

export interface MacroNewsTemplate {
  type: MacroRateType;
  headline: string;
  financeImpactPct: number;
  techImpactPct: number;
  shippingImpactPct: number;
  sentiment: number;
}

export interface SectorNewsTemplate {
  sector: SectorId;
  headline: string;
  impactPct: number;
  sentiment: number;
}

export interface StockFlashNewsTemplate {
  symbol: string;
  headline: string;
  impactPct: number;
  sentiment: number;
}

export const MACRO_RATE_TEMPLATES: MacroNewsTemplate[] = [
  {
    type: 'HIKE_1',
    headline: '【央行決議】通膨黏性仍在！央行宣布升息 1 碼，金融利差擴大、高估值科技股承壓',
    financeImpactPct: 0.05,
    techImpactPct: -0.045,
    shippingImpactPct: -0.02,
    sentiment: -0.35,
  },
  {
    type: 'HIKE_2',
    headline: '【央行決議】抗通膨重拳出擊！央行宣布升息 2 碼，金融股受惠利差、電子成長股明顯修正',
    financeImpactPct: 0.09,
    techImpactPct: -0.085,
    shippingImpactPct: -0.04,
    sentiment: -0.60,
  },
  {
    type: 'HIKE_3',
    headline: '【央行決議】鷹派震撼彈！央行緊急升息 3 碼急煞車，資金緊縮衝擊全市場高估值族群',
    financeImpactPct: 0.13,
    techImpactPct: -0.125,
    shippingImpactPct: -0.06,
    sentiment: -0.82,
  },
  {
    type: 'HOLD',
    headline: '【央行決議】利率連莊按兵不動，央行重申維持市場流動性穩定，各板塊回歸基本面表現',
    financeImpactPct: 0.005,
    techImpactPct: 0.005,
    shippingImpactPct: 0,
    sentiment: 0.05,
  },
  {
    type: 'CUT_1',
    headline: '【央行決議】資金活水來了！央行宣布降息 1 碼刺激景氣，半導體與 AI 成長股估值調升',
    financeImpactPct: -0.02,
    techImpactPct: 0.06,
    shippingImpactPct: 0.03,
    sentiment: 0.50,
  },
  {
    type: 'CUT_2',
    headline: '【央行決議】寬鬆加速！央行宣布降息 2 碼釋出流動性，科技與傳產風險偏好全面回溫',
    financeImpactPct: -0.04,
    techImpactPct: 0.105,
    shippingImpactPct: 0.055,
    sentiment: 0.75,
  },
  {
    type: 'CUT_3',
    headline: '【央行決議】大水漫灌救市！央行罕見一口氣降息 3 碼，成長股估值大幅重評上修',
    financeImpactPct: -0.06,
    techImpactPct: 0.145,
    shippingImpactPct: 0.08,
    sentiment: 0.92,
  },
];

export const SECTOR_NEWS_TEMPLATES: SectorNewsTemplate[] = [
  {
    sector: 'SEMI',
    headline: '【產業快訊】全球晶圓代工產能利用率突破 95%，北美雲端巨頭追加明年先進製程訂單',
    impactPct: 0.085,
    sentiment: 0.65,
  },
  {
    sector: 'SEMI',
    headline: '【產業快訊】成熟製程報價傳出鬆動，外資報告下修半導體供應鏈短線庫存去化速度',
    impactPct: -0.075,
    sentiment: -0.6,
  },
  {
    sector: 'AI_HW',
    headline: '【產業快訊】新一代 AI 伺服器機櫃放量出貨，ODM 廠單月營收看增雙位數',
    impactPct: 0.09,
    sentiment: 0.7,
  },
  {
    sector: 'AI_HW',
    headline: '【產業快訊】關鍵散熱與電源模組缺料，AI 伺服器組裝廠本季出貨時程恐遞延',
    impactPct: -0.08,
    sentiment: -0.65,
  },
  {
    sector: 'IC_DESIGN',
    headline: '【產業快訊】邊緣 AI 旗艦手機晶片大賣，IC 設計大廠獲品牌廠緊急追單',
    impactPct: 0.085,
    sentiment: 0.65,
  },
  {
    sector: 'FINANCE',
    headline: '【產業快訊】金控雙雄前月獲利創同期新高，外資連日大買金融股防禦避險',
    impactPct: 0.065,
    sentiment: 0.55,
  },
  {
    sector: 'IC_DESIGN',
    headline: '【產業快訊】消費性 IC 庫存調整延長，IC 設計廠法說會下修本季營收展望',
    impactPct: -0.08,
    sentiment: -0.65,
  },
  {
    sector: 'FINANCE',
    headline: '【產業快訊】金管會出手打炒房、房貸緊縮，銀行利差與放款成長承壓',
    impactPct: -0.07,
    sentiment: -0.6,
  },
  {
    sector: 'SHIPPING',
    headline: '【產業快訊】紅海航線繞道加劇、歐美線運價單週暴漲 18%，貨櫃航商迎搶艙潮',
    impactPct: 0.11,
    sentiment: 0.75,
  },
  {
    sector: 'SHIPPING',
    headline: '【產業快訊】國際貨櫃運價指數連三週走跌，市場擔憂下半年新船交付潮壓抑運價',
    impactPct: -0.095,
    sentiment: -0.7,
  },
  {
    sector: 'PHARMA',
    headline: '【產業快訊】健保藥價給付遭砍、學名藥價格戰開打，生技醫療類股承壓',
    impactPct: -0.085,
    sentiment: -0.65,
  },
  {
    sector: 'PHARMA',
    headline: '【產業快訊】生技醫療展登場，多項孤兒藥與細胞治療授權案進入最終談判階段',
    impactPct: 0.095,
    sentiment: 0.7,
  },
];

export const STOCK_FLASH_TEMPLATES: StockFlashNewsTemplate[] = [
  {
    symbol: '1001',
    headline: '【突發快訊】1001 晶圓加工製造 2 奈米試產良率大幅超前，調升全年資本支出與毛利率展望！',
    impactPct: 0.13,
    sentiment: 0.85,
  },
  {
    symbol: '1001',
    headline: '【突發快訊】1001 晶圓加工製造廠區遇短暫電力壓降，公司澄清對全年財測影響有限',
    impactPct: -0.11,
    sentiment: -0.8,
  },
  {
    symbol: '1002',
    headline: '【突發快訊】1002 台灣金控宣布提高現金股利配發率，殖利率躍居金控之冠！',
    impactPct: 0.11,
    sentiment: 0.8,
  },
  {
    symbol: '1002',
    headline: '【突發快訊】1002 台灣金控海外分行踩雷、提列大額呆帳準備，法人下修全年獲利預估',
    impactPct: -0.09,
    sentiment: -0.8,
  },
  {
    symbol: '1003',
    headline: '【突發快訊】1003 台灣海運締結超級長約大單，法人急調升全年獲利預估！',
    impactPct: 0.16,
    sentiment: 0.88,
  },
  {
    symbol: '1003',
    headline: '【突發快訊】1003 台灣海運遭國際航商發動價格戰搶市，短線運價承壓',
    impactPct: -0.14,
    sentiment: -0.82,
  },
  {
    symbol: '1004',
    headline: '【突發快訊】1004 緯創智算奪下美系雲端大廠獨家 GPU 基板大單，產能全線滿載！',
    impactPct: 0.15,
    sentiment: 0.85,
  },
  {
    symbol: '1004',
    headline: '【突發快訊】1004 緯創智算傳出遭競爭對手分食部分舊款機櫃訂單，外資調降評等',
    impactPct: -0.13,
    sentiment: -0.8,
  },
  {
    symbol: '1005',
    headline: '【突發快訊】1005 晶華藥科罕見血液疾病新藥獲海外藥監局核准擴大適應症上市！',
    impactPct: 0.22,
    sentiment: 0.95,
  },
  {
    symbol: '1005',
    headline: '【突發快訊】1005 晶華藥科海外三期臨床數據延後公布，市場恐慌性賣壓湧現',
    impactPct: -0.2,
    sentiment: -0.92,
  },
  {
    symbol: '1006',
    headline: '【突發快訊】1006 英偉創發表次世代車用與 AI 運算晶片，獲國際車廠導入！',
    impactPct: 0.14,
    sentiment: 0.85,
  },
  {
    symbol: '1006',
    headline: '【突發快訊】1006 英偉創遭美系競爭對手降價搶單，市場擔憂旗艦晶片毛利率受壓',
    impactPct: -0.12,
    sentiment: -0.8,
  },
  {
    symbol: '1007',
    headline: '【突發快訊】1007 先進微影先進封裝設備獲晶圓大廠追加訂單，明年產能預訂一空！',
    impactPct: 0.14,
    sentiment: 0.86,
  },
  {
    symbol: '1007',
    headline: '【突發快訊】1007 先進微影客戶資本支出遞延，曝光機出貨展望遭下修',
    impactPct: -0.13,
    sentiment: -0.82,
  },
  {
    symbol: '1008',
    headline: '【突發快訊】1008 寶島產險投資收益與核保利潤雙升，全年獲利目標上修！',
    impactPct: 0.1,
    sentiment: 0.78,
  },
  {
    symbol: '1008',
    headline: '【突發快訊】1008 寶島產險颱風災損理賠暴增，本季獲利恐遭侵蝕',
    impactPct: -0.11,
    sentiment: -0.8,
  },
  {
    symbol: '1009',
    headline: '【突發快訊】1009 寶島航空國際線載客率創新高，油價回落推升獲利展望！',
    impactPct: 0.13,
    sentiment: 0.85,
  },
  {
    symbol: '1009',
    headline: '【突發快訊】1009 寶島航空機師工會醞釀罷工，暑假航班面臨取消風險',
    impactPct: -0.15,
    sentiment: -0.88,
  },
  {
    symbol: '1010',
    headline: '【突發快訊】1010 太極散熱 AI 伺服器液冷模組打入美系大廠供應鏈，出貨看倍增！',
    impactPct: 0.16,
    sentiment: 0.9,
  },
  {
    symbol: '1010',
    headline: '【突發快訊】1010 太極散熱同業殺價搶單，散熱模組毛利率遭壓縮',
    impactPct: -0.13,
    sentiment: -0.82,
  },
  {
    symbol: '1011',
    headline: '【突發快訊】1011 康華生醫旗下抗癌新藥三期臨床達主要療效指標，申請藥證在即！',
    impactPct: 0.2,
    sentiment: 0.93,
  },
  {
    symbol: '1011',
    headline: '【突發快訊】1011 康華生醫主力學名藥遭專利訴訟，市場擔憂分食訂單',
    impactPct: -0.16,
    sentiment: -0.88,
  },
  {
    symbol: '1012',
    headline: '【突發快訊】1012 聯智微電車用驅動 IC 打入歐系車廠，明年出貨倍增！',
    impactPct: 0.14,
    sentiment: 0.86,
  },
  {
    symbol: '1012',
    headline: '【突發快訊】1012 聯智微電消費電子庫存調整延長，本季營收展望下修',
    impactPct: -0.12,
    sentiment: -0.8,
  },
  {
    symbol: '1013',
    headline: '【突發快訊】1013 晶合封測先進封裝產能吃緊，獲晶圓大廠追加長約、明年產能預訂一空！',
    impactPct: 0.13,
    sentiment: 0.85,
  },
  {
    symbol: '1013',
    headline: '【突發快訊】1013 晶合封測消費電子復甦不如預期，稼動率下滑且報價遭客戶砍價',
    impactPct: -0.12,
    sentiment: -0.8,
  },
  {
    symbol: '1014',
    headline: '【突發快訊】1014 寶島金控銀行與壽險雙引擎獲利創高，法人上修全年 EPS、現金股利可望加碼！',
    impactPct: 0.08,
    sentiment: 0.75,
  },
  {
    symbol: '1014',
    headline: '【突發快訊】1014 寶島金控海外投資部位受市場波動拖累，本季提列評價損失',
    impactPct: -0.08,
    sentiment: -0.75,
  },
  {
    symbol: '1015',
    headline: '【突發快訊】1015 遠洋航運鐵礦砂與穀物運輸需求轉強，BDI 運價指數連三漲、Q4 獲利看俏！',
    impactPct: 0.14,
    sentiment: 0.85,
  },
  {
    symbol: '1015',
    headline: '【突發快訊】1015 遠洋航運全球船舶供給過剩，日租金跌破成本線、旺季不旺',
    impactPct: -0.13,
    sentiment: -0.82,
  },
  {
    symbol: '1016',
    headline: '【突發快訊】1016 泰坦智造拿下美系雲端大廠次世代 AI 伺服器整機訂單，明年出貨倍增！',
    impactPct: 0.15,
    sentiment: 0.88,
  },
  {
    symbol: '1016',
    headline: '【突發快訊】1016 泰坦智造 AI 伺服器客戶調整資本支出、拉貨遞延，下修本季展望',
    impactPct: -0.13,
    sentiment: -0.82,
  },
  {
    symbol: '1017',
    headline: '【突發快訊】1017 安成醫材高階影像導管獲美國 FDA 510(k) 核准，打入當地醫院通路！',
    impactPct: 0.18,
    sentiment: 0.9,
  },
  {
    symbol: '1017',
    headline: '【突發快訊】1017 安成醫材主力產品遭同業專利訴訟，美國銷售恐受影響',
    impactPct: -0.15,
    sentiment: -0.85,
  },
  {
    symbol: '1018',
    headline: '【突發快訊】1018 曜芯微電 AI ASIC 委託設計案獲國際大廠採用，明年 NRE 收入跳增！',
    impactPct: 0.16,
    sentiment: 0.88,
  },
  {
    symbol: '1018',
    headline: '【突發快訊】1018 曜芯微電成熟製程專案遭客戶砍單，本季營收展望下修',
    impactPct: -0.13,
    sentiment: -0.82,
  },
];