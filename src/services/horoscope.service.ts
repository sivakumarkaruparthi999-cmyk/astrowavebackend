import { queryPostgres, queryPostgresSingle } from '../config/db.js';
import { AstrologyEngineService, RASHIS } from './astrology.service.js';

export interface ZodiacMeta {
  slug: string;
  rashiNumber: number;
  english: string;
  zodiacTelugu: string;
  sanskrit: string;
  rashiTelugu: string;
  lordEn: string;
  lordTe: string;
  elementEn: string;
  elementTe: string;
  datesEn: string;
  compatibleWith: string;
  icon: string;
}

export const ZODIAC_CATALOG: ZodiacMeta[] = [
  {
    slug: 'aries', rashiNumber: 1, english: 'Aries', zodiacTelugu: 'మేషం',
    sanskrit: 'Mesha', rashiTelugu: 'మేష రాశి', lordEn: 'Mars (Mangal)', lordTe: 'కుజ గ్రహం',
    elementEn: 'Fire', elementTe: 'అగ్ని తత్వం', datesEn: 'Mar 21 - Apr 19',
    compatibleWith: 'Leo & Sagittarius', icon: '♈',
  },
  {
    slug: 'taurus', rashiNumber: 2, english: 'Taurus', zodiacTelugu: 'వృషభం',
    sanskrit: 'Vrishabha', rashiTelugu: 'వృషభ రాశి', lordEn: 'Venus (Shukra)', lordTe: 'శుక్ర గ్రహం',
    elementEn: 'Earth', elementTe: 'భూమి తత్వం', datesEn: 'Apr 20 - May 20',
    compatibleWith: 'Virgo & Capricorn', icon: '♉',
  },
  {
    slug: 'gemini', rashiNumber: 3, english: 'Gemini', zodiacTelugu: 'మిథునం',
    sanskrit: 'Mithuna', rashiTelugu: 'మిథున రాశి', lordEn: 'Mercury (Budha)', lordTe: 'బుధ గ్రహం',
    elementEn: 'Air', elementTe: 'వాయు తత్వం', datesEn: 'May 21 - Jun 20',
    compatibleWith: 'Libra & Aquarius', icon: '♊',
  },
  {
    slug: 'cancer', rashiNumber: 4, english: 'Cancer', zodiacTelugu: 'కర్కాటకం',
    sanskrit: 'Karka', rashiTelugu: 'కర్కాటక రాశి', lordEn: 'Moon (Chandra)', lordTe: 'చంద్ర గ్రహం',
    elementEn: 'Water', elementTe: 'జల తత్వం', datesEn: 'Jun 21 - Jul 22',
    compatibleWith: 'Scorpio & Pisces', icon: '♋',
  },
  {
    slug: 'leo', rashiNumber: 5, english: 'Leo', zodiacTelugu: 'సింహం',
    sanskrit: 'Simha', rashiTelugu: 'సింహ రాశి', lordEn: 'Sun (Surya)', lordTe: 'సూర్య గ్రహం',
    elementEn: 'Fire', elementTe: 'అగ్ని తత్వం', datesEn: 'Jul 23 - Aug 22',
    compatibleWith: 'Aries & Sagittarius', icon: '♌',
  },
  {
    slug: 'virgo', rashiNumber: 6, english: 'Virgo', zodiacTelugu: 'కన్య',
    sanskrit: 'Kanya', rashiTelugu: 'కన్యా రాశి', lordEn: 'Mercury (Budha)', lordTe: 'బుధ గ్రహం',
    elementEn: 'Earth', elementTe: 'భూమి తత్వం', datesEn: 'Aug 23 - Sep 22',
    compatibleWith: 'Taurus & Capricorn', icon: '♍',
  },
  {
    slug: 'libra', rashiNumber: 7, english: 'Libra', zodiacTelugu: 'తుల',
    sanskrit: 'Tula', rashiTelugu: 'తులా రాశి', lordEn: 'Venus (Shukra)', lordTe: 'శుక్ర గ్రహం',
    elementEn: 'Air', elementTe: 'వాయు తత్వం', datesEn: 'Sep 23 - Oct 22',
    compatibleWith: 'Gemini & Aquarius', icon: '♎',
  },
  {
    slug: 'scorpio', rashiNumber: 8, english: 'Scorpio', zodiacTelugu: 'వృశ్చికం',
    sanskrit: 'Vrishchika', rashiTelugu: 'వృశ్చిక రాశి', lordEn: 'Mars (Mangal)', lordTe: 'కుజ గ్రహం',
    elementEn: 'Water', elementTe: 'జల తత్వం', datesEn: 'Oct 23 - Nov 21',
    compatibleWith: 'Cancer & Pisces', icon: '♏',
  },
  {
    slug: 'sagittarius', rashiNumber: 9, english: 'Sagittarius', zodiacTelugu: 'ధనుస్సు',
    sanskrit: 'Dhanu', rashiTelugu: 'ధనుస్సు రాశి', lordEn: 'Jupiter (Guru)', lordTe: 'గురు గ్రహం',
    elementEn: 'Fire', elementTe: 'అగ్ని తత్వం', datesEn: 'Nov 22 - Dec 21',
    compatibleWith: 'Aries & Leo', icon: '♐',
  },
  {
    slug: 'capricorn', rashiNumber: 10, english: 'Capricorn', zodiacTelugu: 'మకరం',
    sanskrit: 'Makara', rashiTelugu: 'మకర రాశి', lordEn: 'Saturn (Shani)', lordTe: 'శని గ్రహం',
    elementEn: 'Earth', elementTe: 'భూమి తత్వం', datesEn: 'Dec 22 - Jan 19',
    compatibleWith: 'Taurus & Virgo', icon: '♑',
  },
  {
    slug: 'aquarius', rashiNumber: 11, english: 'Aquarius', zodiacTelugu: 'కుంభం',
    sanskrit: 'Kumbha', rashiTelugu: 'కుంభ రాశి', lordEn: 'Saturn (Shani)', lordTe: 'శని గ్రహం',
    elementEn: 'Air', elementTe: 'వాయు తత్వం', datesEn: 'Jan 20 - Feb 18',
    compatibleWith: 'Gemini & Libra', icon: '♒',
  },
  {
    slug: 'pisces', rashiNumber: 12, english: 'Pisces', zodiacTelugu: 'మీనం',
    sanskrit: 'Meena', rashiTelugu: 'మీన రాశి', lordEn: 'Jupiter (Guru)', lordTe: 'గురు గ్రహం',
    elementEn: 'Water', elementTe: 'జల తత్వం', datesEn: 'Feb 19 - Mar 20',
    compatibleWith: 'Cancer & Scorpio', icon: '♓',
  },
];

// Classical Vedic Chandra Gochar Phala (houses 1..12 from Moon's transit sign relative to Natal Rashi)
interface GocharHouseTemplate {
  rating: number;
  summaryEn: (sign: ZodiacMeta, moonRashiEn: string, sunRashiEn: string, nak: string) => string;
  summaryTe: (sign: ZodiacMeta, moonRashiTe: string, sunRashiTe: string, nak: string) => string;
  careerEn: string; careerTe: string;
  loveEn: string; loveTe: string;
  healthEn: string; healthTe: string;
  financeEn: string; financeTe: string;
  remedyEn: (sign: ZodiacMeta) => string;
  remedyTe: (sign: ZodiacMeta) => string;
}

const GOCHAR_PHALA: Record<number, GocharHouseTemplate> = {
  1: {
    rating: 4.6,
    summaryEn: (s, moonR, _sunR, nak) =>
      `With Moon transiting your own sign (${moonR}) in ${nak} Nakshatra, vitality, confidence, and personal magnetism surge for ${s.english} (${s.sanskrit}). Ideal for initiating important personal decisions.`,
    summaryTe: (s, moonTe, _sunTe, nak) =>
      `ఈరోజు చంద్రుడు మీ ${s.rashiTelugu} (${moonTe})లో ${nak} నక్షత్రంలో సంచరిస్తుండటంతో ఆత్మవిశ్వాసం, శారీరక ఉత్సాహం మరియు మానసిక స్పష్టత పెరుగుతాయి.`,
    careerEn: 'Take visible leadership in key tasks; your clarity draws colleague support.',
    careerTe: 'కార్యాలయంలో మీ నాయకత్వం మరియు స్పష్టమైన నిర్ణయాలకు ప్రశంసలు లభిస్తాయి.',
    loveEn: 'Authentic warmth deepens personal bonds and resolves recent misunderstandings.',
    loveTe: 'కుటుంబ సభ్యులు మరియు భాగస్వామితో ఆప్యాయత, అవగాహన మెరుగుపడతాయి.',
    healthEn: 'Strong physical energy; stay well-hydrated and avoid overexertion.',
    healthTe: 'శక్తి స్థాయి బాగుంటుంది; సరైన విశ్రాంతి మరియు నీరు తీసుకోవడం మంచిది.',
    financeEn: 'Measured spending favors personal comfort without straining savings.',
    financeTe: 'అవసరమైన ఖర్చులపై నియంత్రణ ఉంచుతూ ఆర్థిక ప్రణాళిక పాటించండి.',
    remedyEn: (s) => `Offer white flowers or meditate calmly at sunrise honoring ${s.lordEn}.`,
    remedyTe: (s) => `సూర్యోదయ వేళ ${s.lordTe}ను స్మరిస్తూ ధ్యానం చేయడం శుభఫలితాలను ఇస్తుంది.`,
  },
  2: {
    rating: 3.9,
    summaryEn: (s, moonR, _sunR, nak) =>
      `Moon in your 2nd Dhana Bhava (${moonR}, ${nak} Nakshatra) turns focus for ${s.english} (${s.sanskrit}) toward family conversations, savings, and careful speech.`,
    summaryTe: (s, moonTe, _sunTe, nak) =>
      `చంద్రుడు మీ ధన స్థానమైన 2వ భావంలో (${moonTe}, ${nak} నక్షత్రం) సంచరిస్తున్నందున ${s.rashiTelugu} వారికి కుటుంబ విషయాలు మరియు ఆర్థిక క్రమశిక్షణ ముఖ్యమవుతాయి.`,
    careerEn: 'Double-check numerical reports and speak diplomatically in meetings.',
    careerTe: 'వ్యాపార మరియు ఉద్యోగ చర్చల్లో సంయమనంతో మాట్లాడటం మేలు చేస్తుంది.',
    loveEn: 'Patient listening nurtures harmony in family and close relationships.',
    loveTe: 'కుటుంబంలో ఓపికగా మాట్లాడితే చిన్న అపోహలు తొలగిపోతాయి.',
    healthEn: 'Eat freshly cooked Satvik meals on time; mind throat or eye strain.',
    healthTe: 'సమయానికి తేలికపాటి ఆహారం తీసుకోండి; కంటి, గొంతు ఆరోగ్యంపై శ్రద్ధ పెట్టండి.',
    financeEn: 'Good day to review recurring expenses; postpone impulsive commitments.',
    financeTe: 'అనవసర ఖర్చులను తగ్గించి పొదుపుపై దృష్టి పెట్టండి.',
    remedyEn: () => 'Chant "Om Namo Bhagavate Vasudevaya" before morning meals.',
    remedyTe: () => 'ఉదయం అల్పాహారానికి ముందు "ఓం నమో భగవతే వాసుదేవాయ" జపించండి.',
  },
  3: {
    rating: 4.8,
    summaryEn: (s, moonR, _sunR, nak) =>
      `A highly auspicious 3rd-house Moon transit (${moonR}, ${nak} Nakshatra) empowers ${s.english} (${s.sanskrit}) with courage, short journeys, and decisive breakthroughs.`,
    summaryTe: (s, moonTe, _sunTe, nak) =>
      `మీ పరాక్రమ స్థానమైన 3వ భావంలో (${moonTe}, ${nak} నక్షత్రం) చంద్ర సంచారం వల్ల ${s.rashiTelugu} వారికి ధైర్యం, ప్రయాణ లాభాలు మరియు కొత్త విజయాలు చేకూరుతాయి.`,
    careerEn: 'Negotiations, outreach, media work, and presentations move swiftly forward.',
    careerTe: 'కొత్త ఒప్పందాలు, కమ్యూనికేషన్ మరియు ప్రాజెక్ట్ పనులు వేగంగా పూర్తవుతాయి.',
    loveEn: 'Playful communication sparks joy with siblings, friends, and your partner.',
    loveTe: 'తోబుట్టువులు మరియు భాగస్వామితో ఆనందకరమైన సంభాషణలు జరుగుతాయి.',
    healthEn: 'Vibrant stamina; morning walks or breathwork boost focus further.',
    healthTe: 'శారీరక దృఢత్వం బాగుంటుంది; ప్రాణాయామం ఉత్సాహాన్ని ఇస్తుంది.',
    financeEn: 'Fresh income leads or overdue payments can materialize positively.',
    financeTe: 'ఆకస్మిక ధనలాభం లేదా బకాయిల వసూలుకు అనుకూల సమయం.',
    remedyEn: (s) => `Donate jaggery or fruits to elders while remembering ${s.lordEn}.`,
    remedyTe: (s) => `${s.lordTe} అనుగ్రహం కోసం పెద్దలకు పండ్లు లేదా బెల్లం దానం చేయండి.`,
  },
  4: {
    rating: 3.6,
    summaryEn: (s, moonR, _sunR, nak) =>
      `Moon passing through the 4th Sukha Bhava (${moonR}, ${nak} Nakshatra) invites ${s.english} (${s.sanskrit}) to prioritize domestic peace and emotional grounding over rush.`,
    summaryTe: (s, moonTe, _sunTe, nak) =>
      `చంద్రుడు 4వ భావమైన సుఖ స్థానంలో (${moonTe}, ${nak} నక్షత్రం) ఉండటంతో ${s.rashiTelugu} వారు గృహ శాంతికి మరియు మానసిక ప్రశాంతతకు ప్రాధాన్యం ఇవ్వాలి.`,
    careerEn: 'Steady backend organization works better today than forcing rapid changes.',
    careerTe: 'తొందరపాటు నిర్ణయాలు మాని పెండింగ్ పనులను ప్రశాంతంగా పూర్తి చేయండి.',
    loveEn: 'Seeking comfort at home and caring for motherly figures restores balance.',
    loveTe: 'ఇంటి వాతావరణంలో ఆనందం, తల్లిదండ్రుల ఆశీస్సులు లభిస్తాయి.',
    healthEn: 'Guard against chest congestion or restless sleep; unwind early.',
    healthTe: 'సరిపడా నిద్ర మరియు విశ్రాంతి తీసుకోవడం వల్ల ఒత్తిడి తగ్గుతుంది.',
    financeEn: 'Home or vehicle maintenance costs may arise; keep buffers intact.',
    financeTe: 'గృహ అవసరాలు లేదా వాహన ఖర్చులపై జాగ్రత్త అవసరం.',
    remedyEn: () => 'Light a ghee lamp near the Tulsi plant at dusk.',
    remedyTe: () => 'సాయంత్రం తులసి కోట వద్ద నేతి దీపం వెలిగించండి.',
  },
  5: {
    rating: 4.1,
    summaryEn: (s, moonR, _sunR, nak) =>
      `Moon illuminates the 5th Vidya & Mantra Bhava (${moonR}, ${nak} Nakshatra), sharpening ${s.english} (${s.sanskrit}) intellect, creativity, and intuitive problem-solving.`,
    summaryTe: (s, moonTe, _sunTe, nak) =>
      `5వ భావమైన బుద్ధి స్థానంలో (${moonTe}, ${nak} నక్షత్రం) చంద్ర సంచారం ${s.rashiTelugu} వారికి సృజనాత్మకత, విద్యలో పురోగతి మరియు సంతాన ఆనందాన్ని ఇస్తుంది.`,
    careerEn: 'Creative strategies, research, and mentoring younger teammates shine.',
    careerTe: 'సృజనాత్మక ఆలోచనలు, అధ్యయనం మరియు ప్రణాళికలు మంచి ఫలితాలిస్తాయి.',
    loveEn: 'Romantic gestures and joyful time with children brighten the day.',
    loveTe: 'ప్రేమ సంబంధాల్లో మధుర క్షణాలు, పిల్లల నుండి శుభవార్తలు ఉంటాయి.',
    healthEn: 'Mind digestive balance; favor warm water and light meals.',
    healthTe: 'జీర్ణవ్యవస్థ ఆరోగ్యం కోసం మితాహారం మరియు గోరువెచ్చని నీరు తీసుకోండి.',
    financeEn: 'Long-term investments benefit from analytical study rather than speculation.',
    financeTe: 'భావోద్వేగ పెట్టుబడులకు బదులుగా సుదీర్ఘ ఆర్థిక ప్రణాళిక మేలు.',
    remedyEn: () => 'Recite Gayatri Mantra 11 times in the morning for clarity.',
    remedyTe: () => 'ఉదయం 11 సార్లు గాయత్రీ మంత్రం జపించడం మేధస్సును పెంచుతుంది.',
  },
  6: {
    rating: 4.7,
    summaryEn: (s, moonR, _sunR, nak) =>
      `Favorable 6th-house Chandra transit (${moonR}, ${nak} Nakshatra) grants ${s.english} (${s.sanskrit}) victory over obstacles, health recovery, and productive discipline.`,
    summaryTe: (s, moonTe, _sunTe, nak) =>
      `చంద్రుడు శుభకరమైన 6వ భావంలో (${moonTe}, ${nak} నక్షత్రం) ఉండటంతో ${s.rashiTelugu} వారికి శత్రు జయం, ఆరోగ్య మెరుగుదల మరియు పనుల్లో విజయం లభిస్తాయి.`,
    careerEn: 'Resolve pending disputes, clear backlogs, and impress seniors with precision.',
    careerTe: 'పెండింగ్ పనులు పూర్తవుతాయి; పోటీ పరీక్షలు మరియు ఉద్యోగ ప్రయత్నాలు ఫలిస్తాయి.',
    loveEn: 'Helpful actions speak louder than grand words in your relationships.',
    loveTe: 'పరస్పర సహకారంతో కుటుంబ సంబంధాలు మరింత బలపడతాయి.',
    healthEn: 'Great day to strengthen immunity, exercise routines, or medical follow-ups.',
    healthTe: 'ఆరోగ్య పునరుద్ధరణకు మరియు వ్యాయామం ప్రారంభించేందుకు ఉత్తమ రోజు.',
    financeEn: 'Clearing small dues or recovering owed sums improves cash flow.',
    financeTe: 'పాత బాకీలు వసూలు కావడం లేదా అప్పులు తగ్గే అవకాశం ఉంది.',
    remedyEn: (s) => `Feed birds or offer water to needy travelers honoring ${s.lordEn}.`,
    remedyTe: (s) => `${s.lordTe} శాంతి కోసం పక్షులకు ఆహారం లేదా దాహార్తికి నీరు అందించండి.`,
  },
  7: {
    rating: 4.5,
    summaryEn: (s, moonR, sunR, nak) =>
      `Moon aspects your sign from the 7th Partnership Bhava (${moonR}, ${nak} Nakshatra) while Sun transits ${sunR}, elevating collaborations and social grace for ${s.english}.`,
    summaryTe: (s, moonTe, sunTe, nak) =>
      `7వ భావం నుండి చంద్ర దృష్టి (${moonTe}, ${nak} నక్షత్రం) మరియు ${sunTe}లో సూర్య సంచారం వల్ల ${s.rashiTelugu} వారికి భాగస్వామ్య వ్యాపారాలు, సామాజిక గౌరవం పెరుగుతాయి.`,
    careerEn: 'Client meetings, joint ventures, and public partnerships progress smoothly.',
    careerTe: 'భాగస్వామ్య ఒప్పందాలు మరియు క్లయింట్ చర్చలు విజయవంతమవుతాయి.',
    loveEn: 'Mutual understanding and romantic harmony flourish through shared plans.',
    loveTe: 'జీవిత భాగస్వామితో సఖ్యత మరియు ఆనందకరమైన ప్రయాణ సూచనలు ఉన్నాయి.',
    healthEn: 'Good vitality; balance work hours with calming evening stretches.',
    healthTe: 'ఉత్సాహంగా ఉంటారు; సాయంత్రం ప్రశాంతమైన నడక ఆరోగ్యానికి మేలు.',
    financeEn: 'Commercial trade and collaborative deals look promising today.',
    financeTe: 'వ్యాపార భాగస్వామ్యాల ద్వారా ధనలాభం పొందే అవకాశం ఉంది.',
    remedyEn: () => 'Chant "Om Shukraya Namah" or share sweets with family.',
    remedyTe: () => 'కుటుంబ సభ్యులతో తీపి పంచుకొని శుక్ర ధ్యానం చేయడం శుభప్రదం.',
  },
  8: {
    rating: 3.3,
    summaryEn: (s, moonR, _sunR, nak) =>
      `Chandrashtama awareness: Moon transits the 8th house (${moonR}, ${nak} Nakshatra) from ${s.english} (${s.sanskrit}). Keep your schedule calm, verify details twice, and avoid rash promises.`,
    summaryTe: (s, moonTe, _sunTe, nak) =>
      `చంద్రాష్టమ జాగ్రత్త: చంద్రుడు మీ 8వ భావంలో (${moonTe}, ${nak} నక్షత్రం) సంచరిస్తున్నందున ${s.rashiTelugu} వారు తొందరపాటు నిర్ణయాలు, వాదనలు మాని ప్రశాంతంగా ఉండాలి.`,
    careerEn: 'Stick to routine deliverables; postpone major launches or risky confrontations.',
    careerTe: 'కీలక మార్పులు వాయిదా వేసి రోజువారీ పనులపైనే దృష్టి పెట్టండి.',
    loveEn: 'Give loved ones breathing room and avoid reacting to minor remarks.',
    loveTe: 'మాటల్లో సంయమనం పాటించడం వల్ల అనవసర విభేదాలు రాకుండా ఉంటాయి.',
    healthEn: 'Drive carefully, avoid late-night spicy food, and prioritize meditation.',
    healthTe: 'ప్రయాణాల్లో జాగ్రత్త అవసరం; ధ్యానం మరియు విశ్రాంతితో మనసు ప్రశాంతంగా ఉంచండి.',
    financeEn: 'Hold off on high-risk trades, loans, or impulse online purchases today.',
    financeTe: 'పెద్ద ఆర్థిక లావాదేవీలు లేదా కొత్త అప్పులకు ఈరోజు దూరంగా ఉండండి.',
    remedyEn: () => 'Recite Maha Mrityunjaya Mantra ("Om Tryambakam Yajamahe") 11 times.',
    remedyTe: () => 'ఈరోజు 11 సార్లు మహా మృత్యుంజయ మంత్రం జపించడం రక్షణ ఇస్తుంది.',
  },
  9: {
    rating: 4.4,
    summaryEn: (s, moonR, _sunR, nak) =>
      `Fortunate 9th Dharma & Bhagya Bhava Moon (${moonR}, ${nak} Nakshatra) blesses ${s.english} (${s.sanskrit}) with mentor support, spiritual clarity, and long-range optimism.`,
    summaryTe: (s, moonTe, _sunTe, nak) =>
      `భాగ్య స్థానమైన 9వ భావంలో (${moonTe}, ${nak} నక్షత్రం) చంద్ర సంచారం వల్ల ${s.rashiTelugu} వారికి దైవానుగ్రహం, పెద్దల సలహా మరియు పనుల్లో అదృష్టం తోడవుతాయి.`,
    careerEn: 'Higher learning, advisory guidance, and ethical leadership unlock advancement.',
    careerTe: 'ఉన్నత విద్య, పరిశోధన మరియు అనుభవజ్ఞుల సలహాలతో మంచి పురోగతి ఉంటుంది.',
    loveEn: 'Meaningful spiritual or philosophical conversations strengthen intimacy.',
    loveTe: 'ఆధ్యాత్మిక కార్యక్రమాల్లో కుటుంబ సమేతంగా పాల్గొనడం ఆనందాన్ని ఇస్తుంది.',
    healthEn: 'Calm mental outlook reduces stress and boosts overall wellbeing.',
    healthTe: 'మానసిక ప్రశాంతత మరియు ఉత్సాహం ఆరోగ్యాన్ని మెరుగుపరుస్తాయి.',
    financeEn: 'Fortune favors long-term planning and ethical charitable giving.',
    financeTe: 'ధర్మబద్ధమైన మార్గాల్లో ఆర్థిక లాభం మరియు శుభకార్య ఖర్చులు ఉంటాయి.',
    remedyEn: () => 'Visit a temple or offer yellow sandalwood/turmeric before starting work.',
    remedyTe: () => 'పసుపు లేదా గంధంతో దేవతార్చన చేసి దినచర్య ప్రారంభించండి.',
  },
  10: {
    rating: 4.8,
    summaryEn: (s, moonR, _sunR, nak) =>
      `Peak Karma Bhava Moon transit (${moonR}, ${nak} Nakshatra) elevates ${s.english} (${s.sanskrit}) professional recognition, authority, and accomplishment.`,
    summaryTe: (s, moonTe, _sunTe, nak) =>
      `కర్మ స్థానమైన 10వ భావంలో (${moonTe}, ${nak} నక్షత్రం) చంద్ర సంచారం ${s.rashiTelugu} వారికి వృత్తి, వ్యాపారాల్లో గొప్ప గుర్తింపు, పదోన్నతి మరియు విజయాలను అందిస్తుంది.`,
    careerEn: 'Present bold work to decision-makers; promotions and milestones align strongly.',
    careerTe: 'ఉద్యోగ మరియు వ్యాపార రంగాల్లో మీ శ్రమకు తగిన గౌరవం, పురస్కారం లభిస్తాయి.',
    loveEn: 'Share your professional wins gracefully while carving out quality family evening time.',
    loveTe: 'పని ఒత్తిడి మధ్యలోనూ కుటుంబంతో ఆనందకరమైన సమయం గడుపుతారు.',
    healthEn: 'Steady stamina throughout the day; stretch shoulders and back regularly.',
    healthTe: 'ఆరోగ్యం ఉత్సాహంగా ఉంటుంది; వెన్నెముక మరియు మెడ వ్యాయామాలు మంచివి.',
    financeEn: 'Strong career momentum reinforces reliable cash inflows and bonuses.',
    financeTe: 'వృత్తిపరమైన విజయం ద్వారా ఆదాయ వృద్ధి స్పష్టంగా కనిపిస్తుంది.',
    remedyEn: () => 'Offer water (Arghya) to the rising Sun and express gratitude.',
    remedyTe: () => 'ఉదయించే సూర్యునికి అర్ఘ్యం సమర్పించి కృతజ్ఞత తెలియజేయండి.',
  },
  11: {
    rating: 4.9,
    summaryEn: (s, moonR, sunR, nak) =>
      `Supreme 11th Labha Bhava Moon (${moonR}, ${nak} Nakshatra) with Sun in ${sunR} unlocks financial gains, supportive friendships, and wish fulfillment for ${s.english}.`,
    summaryTe: (s, moonTe, sunTe, nak) =>
      `అత్యంత శుభకరమైన లాభ స్థానం 11వ భావంలో (${moonTe}, ${nak} నక్షత్రం) చంద్ర సంచారం మరియు ${sunTe}లో సూర్యుని స్థితి వల్ల ${s.rashiTelugu} వారికి ఆర్థిక లాభం, కోరికలు నెరవేరడం కలుగుతాయి.`,
    careerEn: 'Networking, community support, and high-visibility milestones pay off handsomely.',
    careerTe: 'స్నేహితులు మరియు సహోద్యోగుల సహకారంతో ముఖ్యమైన లక్ష్యాలు సిద్ధిస్తాయి.',
    loveEn: 'Social celebrations and warm gatherings bring joy to couples and singles alike.',
    loveTe: 'మిత్రులు, ఆత్మీయులతో కలిసి శుభకార్యాలు మరియు సంతోషాన్ని పంచుకుంటారు.',
    healthEn: 'High spirits and harmonious energy uplift mood and resilience.',
    healthTe: 'ఆరోగ్యం మరియు మానసిక ఉల్లాసం అత్యుత్తమ స్థాయిలో ఉంటాయి.',
    financeEn: 'Excellent day for profit realization, salary growth talks, or wise investments.',
    financeTe: 'వ్యాపార లాభాలు, బోనస్ లేదా ఆర్థిక వృద్ధికి ఇది అద్భుతమైన రోజు.',
    remedyEn: () => 'Share a portion of earnings or sweets with friends or charitable causes.',
    remedyTe: () => 'మీ ఆనందాన్ని పేదలకు అన్నదానం లేదా స్వీట్లు పంచడం ద్వారా వ్యక్తపరచండి.',
  },
  12: {
    rating: 3.5,
    summaryEn: (s, moonR, _sunR, nak) =>
      `Reflective 12th Vyaya & Moksha Bhava Moon (${moonR}, ${nak} Nakshatra) advises ${s.english} (${s.sanskrit}) to safeguard expenses, rest well, and cultivate quiet inner clarity.`,
    summaryTe: (s, moonTe, _sunTe, nak) =>
      `12వ వ్యయ స్థానంలో (${moonTe}, ${nak} నక్షత్రం) చంద్ర సంచారం వల్ల ${s.rashiTelugu} వారు ఖర్చులను అదుపులో ఉంచుకొని ఆధ్యాత్మిక చింతన, విశ్రాంతికి సమయం కేటాయించాలి.`,
    careerEn: 'Behind-the-scenes research, foreign coordination, and planning succeed quietly.',
    careerTe: 'విదేశీ వ్యవహారాలు, పరిశోధన మరియు నిశ్శబ్ద ప్రణాళికలు ఫలిస్తాయి.',
    loveEn: 'Forgive minor slights and enjoy calm evening quiet together.',
    loveTe: 'చిన్నపాటి అభిప్రాయభేదాలను వదిలి ప్రశాంతంగా సంభాషించండి.',
    healthEn: 'Avoid digital fatigue late at night; restorative sleep restores tomorrow’s vigor.',
    healthTe: 'కంటి అలసట మరియు నిద్రలేమి తగ్గించుకోవడానికి త్వరగా విశ్రాంతి తీసుకోండి.',
    financeEn: 'Budget carefully for unexpected travel or charity; defer non-essential outlays.',
    financeTe: 'అనవసర ఖర్చులు తగ్గించి అత్యవసర నిధిని కాపాడుకోండి.',
    remedyEn: () => 'Listen to Vishnu Sahasranama or practice 10 minutes of deep breathing before sleep.',
    remedyTe: () => 'నిద్రకు ముందు విష్ణు సహస్రనామం వినడం లేదా ధ్యానం చేయడం మంచిది.',
  },
};

const LUCKY_COLORS_BY_LORD: Record<string, { en: string; te: string }> = {
  Mars: { en: 'Crimson Saffron', te: 'కుంకుమ ఎరుపు' },
  Venus: { en: 'Pearl White', te: 'ముత్యపు తెలుపు' },
  Mercury: { en: 'Emerald Green', te: 'పచ్చ రంగు' },
  Moon: { en: 'Silver Cream', te: 'వెండి తెలుపు' },
  Sun: { en: 'Golden Amber', te: 'బంగారు పసుపు' },
  Jupiter: { en: 'Saffron Yellow', te: 'పసుపు రంగు' },
  Saturn: { en: 'Royal Indigo', te: 'నీలం రంగు' },
};

const DEFAULT_HOROSCOPE_TZ = 'Asia/Kolkata';

export function getIstDateString(referenceDate: Date | string = new Date()): string {
  if (typeof referenceDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(referenceDate.trim())) {
    return referenceDate.trim();
  }
  const dt = referenceDate instanceof Date ? referenceDate : new Date(referenceDate);
  if (isNaN(dt.getTime())) {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: DEFAULT_HOROSCOPE_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  }
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: DEFAULT_HOROSCOPE_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(dt);
}

export function normalizeZodiacSign(rawSign: string): ZodiacMeta | null {
  const clean = String(rawSign || '').trim().toLowerCase();
  if (!clean) return null;
  const numeric = Number(clean);
  if (Number.isInteger(numeric) && numeric >= 1 && numeric <= 12) {
    return ZODIAC_CATALOG[numeric - 1] || null;
  }
  return (
    ZODIAC_CATALOG.find(
      (z) =>
        z.slug === clean ||
        z.english.toLowerCase() === clean ||
        z.sanskrit.toLowerCase() === clean ||
        z.zodiacTelugu === rawSign.trim() ||
        z.rashiTelugu === rawSign.trim()
    ) || null
  );
}

export interface DailyHoroscopeRecord {
  dateIst: string;
  timezone: string;
  sign: string;
  rashiNumber: number;
  rashiEnglish: string;
  rashiSanskrit: string;
  rashiTelugu: string;
  zodiacEnglish: string;
  zodiacTelugu: string;
  icon: string;
  datesEn: string;
  lordEn: string;
  lordTe: string;
  moonRashiToday: string;
  moonRashiTodayTelugu: string;
  sunRashiToday: string;
  nakshatraToday: string;
  gocharHouse: number;
  rating: number;
  luckyNumber: number;
  luckyColor: string;
  luckyColorTelugu: string;
  compatibility: string;
  prediction: string;
  predictionEn: string;
  predictionTe: string;
  sections: {
    career: { en: string; te: string };
    love: { en: string; te: string };
    health: { en: string; te: string };
    finance: { en: string; te: string };
    remedy: { en: string; te: string };
  };
  transitSummary: Record<string, any>;
}

// Per-(dateIst:signSlug) deterministic cache — strictly isolated so signs or dates never collide
const memoryHoroscopeCache = new Map<string, DailyHoroscopeRecord>();

export class HoroscopeService {
  static buildHoroscopeForDateAndSign(dateIst: string, meta: ZodiacMeta): DailyHoroscopeRecord {
    // Evaluate sidereal sky at 06:00 AM IST in New Delhi
    const ephemeris = AstrologyEngineService.generateKundli({
      name: `Transit ${dateIst}`,
      birthDate: dateIst,
      birthTime: '06:00:00',
      birthPlace: 'New Delhi, India',
      latitude: 28.6139,
      longitude: 77.209,
      timezone: DEFAULT_HOROSCOPE_TZ,
      ayanamsha: 'LAHIRI',
    });

    const moonRashiIdx = Math.max(0, (ephemeris.moonDetails.rashiNumber || 1) - 1);
    const moonRashiMeta = RASHIS[moonRashiIdx];
    const sunPlanet = ephemeris.planets.Sun;
    const sunRashiIdx = Math.max(0, (sunPlanet.rashiNumber || 1) - 1);
    const sunRashiMeta = RASHIS[sunRashiIdx];
    const nakshatraToday = ephemeris.moonDetails.nakshatra;

    // Gochar House (1..12) from Natal Rashi to Today's Sidereal Moon Rashi
    const gocharHouse = (((moonRashiMeta.number - meta.rashiNumber) + 12) % 12) + 1;
    const template = GOCHAR_PHALA[gocharHouse] || GOCHAR_PHALA[1];

    const istDateObj = new Date(`${dateIst}T00:00:00Z`);
    const dayOfMonth = istDateObj.getUTCDate();
    const luckyNumber = ((meta.rashiNumber + gocharHouse + dayOfMonth) % 9) + 1;

    const rulerWord = meta.lordEn.split(' ')[0];
    const colorPair = LUCKY_COLORS_BY_LORD[rulerWord] || { en: 'Saffron Gold', te: 'కాషాయ బంగారు' };

    const predictionEn = template.summaryEn(meta, `${moonRashiMeta.sanskrit} (${moonRashiMeta.english})`, `${sunRashiMeta.sanskrit}`, nakshatraToday);
    const predictionTe = template.summaryTe(meta, moonRashiMeta.telugu, sunRashiMeta.telugu, nakshatraToday);

    return {
      dateIst,
      timezone: DEFAULT_HOROSCOPE_TZ,
      sign: meta.slug,
      rashiNumber: meta.rashiNumber,
      rashiEnglish: meta.english,
      rashiSanskrit: meta.sanskrit,
      rashiTelugu: meta.rashiTelugu,
      zodiacEnglish: meta.english,
      zodiacTelugu: meta.zodiacTelugu,
      icon: meta.icon,
      datesEn: meta.datesEn,
      lordEn: meta.lordEn,
      lordTe: meta.lordTe,
      moonRashiToday: `${moonRashiMeta.sanskrit} (${moonRashiMeta.english})`,
      moonRashiTodayTelugu: moonRashiMeta.telugu,
      sunRashiToday: `${sunRashiMeta.sanskrit} (${sunRashiMeta.english})`,
      nakshatraToday,
      gocharHouse,
      rating: template.rating,
      luckyNumber,
      luckyColor: colorPair.en,
      luckyColorTelugu: colorPair.te,
      compatibility: meta.compatibleWith,
      prediction: predictionEn,
      predictionEn,
      predictionTe,
      sections: {
        career: { en: template.careerEn, te: template.careerTe },
        love: { en: template.loveEn, te: template.loveTe },
        health: { en: template.healthEn, te: template.healthTe },
        finance: { en: template.financeEn, te: template.financeTe },
        remedy: { en: template.remedyEn(meta), te: template.remedyTe(meta) },
      },
      transitSummary: {
        moonRashiNumber: moonRashiMeta.number,
        moonDegree: ephemeris.planets.Moon.degree,
        sunRashiNumber: sunRashiMeta.number,
        sunDegree: ephemeris.planets.Sun.degree,
        marsRashi: ephemeris.planets.Mars.rashi,
        jupiterRashi: ephemeris.planets.Jupiter.rashi,
        saturnRashi: ephemeris.planets.Saturn.rashi,
        engineVersion: ephemeris.engineVersion,
      },
    };
  }

  private static mapDbRow(row: any, meta: ZodiacMeta, dateIst: string): DailyHoroscopeRecord {
    const rulerWord = meta.lordEn.split(' ')[0];
    const defaultColors = LUCKY_COLORS_BY_LORD[rulerWord] || { en: 'Saffron Gold', te: 'కాషాయ బంగారు' };
    return {
      dateIst,
      timezone: row.timezone || DEFAULT_HOROSCOPE_TZ,
      sign: meta.slug,
      rashiNumber: Number(row.rashi_number || meta.rashiNumber),
      rashiEnglish: row.rashi_english || meta.english,
      rashiSanskrit: row.rashi_sanskrit || meta.sanskrit,
      rashiTelugu: row.rashi_telugu || meta.rashiTelugu,
      zodiacEnglish: row.zodiac_english || meta.english,
      zodiacTelugu: row.zodiac_telugu || meta.zodiacTelugu,
      icon: meta.icon,
      datesEn: meta.datesEn,
      lordEn: meta.lordEn,
      lordTe: meta.lordTe,
      moonRashiToday: row.moon_rashi_today,
      moonRashiTodayTelugu: RASHIS[(Number(row.transit_summary?.moonRashiNumber || 1) - 1)]?.telugu || '',
      sunRashiToday: row.sun_rashi_today,
      nakshatraToday: row.nakshatra_today,
      gocharHouse: Number(row.gochar_house),
      rating: Number(row.rating_score || 4.0),
      luckyNumber: Number(row.lucky_number || 1),
      luckyColor: row.lucky_color_en || defaultColors.en,
      luckyColorTelugu: row.lucky_color_te || defaultColors.te,
      compatibility: row.compatibility_sign || meta.compatibleWith,
      prediction: row.prediction_en,
      predictionEn: row.prediction_en,
      predictionTe: row.prediction_te,
      sections: {
        career: { en: row.career_en, te: row.career_te },
        love: { en: row.love_en, te: row.love_te },
        health: { en: row.health_en, te: row.health_te },
        finance: { en: row.finance_en, te: row.finance_te },
        remedy: { en: row.remedy_en, te: row.remedy_te },
      },
      transitSummary: row.transit_summary || {},
    };
  }

  static async getDailyHoroscope(signInput: string, dateInput?: string | Date): Promise<DailyHoroscopeRecord> {
    const meta = normalizeZodiacSign(signInput);
    if (!meta) {
      throw new Error(`Unsupported zodiac sign: "${signInput}"`);
    }
    const dateIst = getIstDateString(dateInput);
    const cacheKey = `${dateIst}:${meta.slug}`;

    const cached = memoryHoroscopeCache.get(cacheKey);
    if (cached && cached.dateIst === dateIst && cached.sign === meta.slug) {
      return cached;
    }

    // Check PostgreSQL daily_horoscopes table for exact (horoscope_date, sign_slug)
    try {
      const existing = await queryPostgresSingle(
        `SELECT * FROM daily_horoscopes WHERE horoscope_date = $1::date AND sign_slug = $2`,
        [dateIst, meta.slug]
      );
      if (existing && existing.sign_slug === meta.slug) {
        const mapped = this.mapDbRow(existing, meta, dateIst);
        memoryHoroscopeCache.set(cacheKey, mapped);
        return mapped;
      }
    } catch {
      // Fall back cleanly if DB table hasn't been created yet
    }

    const generated = this.buildHoroscopeForDateAndSign(dateIst, meta);

    try {
      await queryPostgres(
        `INSERT INTO daily_horoscopes (
           horoscope_date, sign_slug, rashi_number, rashi_english, rashi_sanskrit, rashi_telugu,
           zodiac_english, zodiac_telugu, moon_rashi_today, sun_rashi_today, nakshatra_today,
           gochar_house, prediction_en, prediction_te, career_en, career_te, love_en, love_te,
           health_en, health_te, finance_en, finance_te, remedy_en, remedy_te,
           lucky_number, lucky_color_en, lucky_color_te, compatibility_sign, rating_score,
           transit_summary, timezone
         )
         VALUES (
           $1::date, $2, $3, $4, $5, $6,
           $7, $8, $9, $10, $11,
           $12, $13, $14, $15, $16, $17, $18,
           $19, $20, $21, $22, $23, $24,
           $25, $26, $27, $28, $29,
           $30::jsonb, $31
         )
         ON CONFLICT (horoscope_date, sign_slug) DO UPDATE SET
           prediction_en = EXCLUDED.prediction_en,
           prediction_te = EXCLUDED.prediction_te,
           moon_rashi_today = EXCLUDED.moon_rashi_today,
           sun_rashi_today = EXCLUDED.sun_rashi_today,
           nakshatra_today = EXCLUDED.nakshatra_today,
           gochar_house = EXCLUDED.gochar_house,
           transit_summary = EXCLUDED.transit_summary,
           updated_at = NOW()`,
        [
          dateIst, generated.sign, generated.rashiNumber, generated.rashiEnglish, generated.rashiSanskrit, generated.rashiTelugu,
          generated.zodiacEnglish, generated.zodiacTelugu, generated.moonRashiToday, generated.sunRashiToday, generated.nakshatraToday,
          generated.gocharHouse, generated.predictionEn, generated.predictionTe,
          generated.sections.career.en, generated.sections.career.te,
          generated.sections.love.en, generated.sections.love.te,
          generated.sections.health.en, generated.sections.health.te,
          generated.sections.finance.en, generated.sections.finance.te,
          generated.sections.remedy.en, generated.sections.remedy.te,
          generated.luckyNumber, generated.luckyColor, generated.luckyColorTelugu,
          generated.compatibility, generated.rating, JSON.stringify(generated.transitSummary), generated.timezone,
        ]
      );
    } catch {
      // Non-fatal persistence
    }

    memoryHoroscopeCache.set(cacheKey, generated);
    return generated;
  }

  static async getAllDailyHoroscopes(dateInput?: string | Date): Promise<{
    dateIst: string;
    timezone: string;
    signs: DailyHoroscopeRecord[];
  }> {
    const dateIst = getIstDateString(dateInput);
    const signs = await Promise.all(ZODIAC_CATALOG.map((z) => this.getDailyHoroscope(z.slug, dateIst)));
    return {
      dateIst,
      timezone: DEFAULT_HOROSCOPE_TZ,
      signs,
    };
  }
}
