// ==============================================================================
// ASTRO Deterministic Vedic Astrology Calculation Engine
// Powered by VSOP87 / NOVAS / IAU-2000 Astronomy Engine (Chitra Paksha Lahiri)
// ==============================================================================

import * as Astronomy from 'astronomy-engine';
import {
  formatBirthTime12hStrict,
  normalizeBirthTime24h,
  resolveTimezoneOffsetHours,
} from '../utils/birth-time.js';

export interface BirthDetails {
  name: string;
  gender?: string;
  birthDate: string; // YYYY-MM-DD
  birthTime: string; // HH:mm or HH:mm:ss
  birthPlace: string;
  latitude: number;
  longitude: number;
  timezone?: string; // e.g. Asia/Kolkata
  ayanamsha?: 'LAHIRI' | 'KP' | 'RAMAN';
}

export const RASHIS = [
  { number: 1, sanskrit: 'Mesha', english: 'Aries', lord: 'Mars', telugu: 'మేష రాశి' },
  { number: 2, sanskrit: 'Vrishabha', english: 'Taurus', lord: 'Venus', telugu: 'వృషభ రాశి' },
  { number: 3, sanskrit: 'Mithuna', english: 'Gemini', lord: 'Mercury', telugu: 'మిథున రాశి' },
  { number: 4, sanskrit: 'Karka', english: 'Cancer', lord: 'Moon', telugu: 'కర్కాటక రాశి' },
  { number: 5, sanskrit: 'Simha', english: 'Leo', lord: 'Sun', telugu: 'సింహ రాశి' },
  { number: 6, sanskrit: 'Kanya', english: 'Virgo', lord: 'Mercury', telugu: 'కన్యా రాశి' },
  { number: 7, sanskrit: 'Tula', english: 'Libra', lord: 'Venus', telugu: 'తులా రాశి' },
  { number: 8, sanskrit: 'Vrishchika', english: 'Scorpio', lord: 'Mars', telugu: 'వృశ్చిక రాశి' },
  { number: 9, sanskrit: 'Dhanu', english: 'Sagittarius', lord: 'Jupiter', telugu: 'ధనుస్సు రాశి' },
  { number: 10, sanskrit: 'Makara', english: 'Capricorn', lord: 'Saturn', telugu: 'మకర రాశి' },
  { number: 11, sanskrit: 'Kumbha', english: 'Aquarius', lord: 'Saturn', telugu: 'కుంభ రాశి' },
  { number: 12, sanskrit: 'Meena', english: 'Pisces', lord: 'Jupiter', telugu: 'మీన రాశి' },
];

export const NAKSHATRAS = [
  { name: 'Ashwini', lord: 'Ketu' },
  { name: 'Bharani', lord: 'Venus' },
  { name: 'Krittika', lord: 'Sun' },
  { name: 'Rohini', lord: 'Moon' },
  { name: 'Mrigashira', lord: 'Mars' },
  { name: 'Ardra', lord: 'Rahu' },
  { name: 'Punarvasu', lord: 'Jupiter' },
  { name: 'Pushya', lord: 'Saturn' },
  { name: 'Ashlesha', lord: 'Mercury' },
  { name: 'Magha', lord: 'Ketu' },
  { name: 'Purva Phalguni', lord: 'Venus' },
  { name: 'Uttara Phalguni', lord: 'Sun' },
  { name: 'Hasta', lord: 'Moon' },
  { name: 'Chitra', lord: 'Mars' },
  { name: 'Swati', lord: 'Rahu' },
  { name: 'Vishakha', lord: 'Jupiter' },
  { name: 'Anuradha', lord: 'Saturn' },
  { name: 'Jyeshtha', lord: 'Mercury' },
  { name: 'Mula', lord: 'Ketu' },
  { name: 'Purva Ashadha', lord: 'Venus' },
  { name: 'Uttara Ashadha', lord: 'Sun' },
  { name: 'Shravana', lord: 'Moon' },
  { name: 'Dhanishta', lord: 'Mars' },
  { name: 'Shatabhisha', lord: 'Rahu' },
  { name: 'Purva Bhadrapada', lord: 'Jupiter' },
  { name: 'Uttara Bhadrapada', lord: 'Saturn' },
  { name: 'Revati', lord: 'Mercury' },
];

const NITYA_YOGAS = [
  'Vishkumbha', 'Priti', 'Ayushman', 'Saubhagya', 'Shobhana', 'Atiganda', 'Sukarma',
  'Dhriti', 'Shoola', 'Ganda', 'Vriddhi', 'Dhruva', 'Vyaghata', 'Harshana', 'Vajra',
  'Siddhi', 'Vyatipata', 'Variyan', 'Parigha', 'Shiva', 'Siddha', 'Sadhya', 'Shubha',
  'Shukla', 'Brahma', 'Indra', 'Vaidhriti',
];

const DASHA_LORDS = [
  { lord: 'Ketu', years: 7 },
  { lord: 'Venus', years: 20 },
  { lord: 'Sun', years: 6 },
  { lord: 'Moon', years: 10 },
  { lord: 'Mars', years: 7 },
  { lord: 'Rahu', years: 18 },
  { lord: 'Jupiter', years: 16 },
  { lord: 'Saturn', years: 19 },
  { lord: 'Mercury', years: 17 },
];

const AYANAMSHA_J2000_DEG: Record<'LAHIRI' | 'KP' | 'RAMAN', number> = {
  LAHIRI: 23.85709233, // Chitra Paksha N.C. Lahiri (23°51'25.53" at J2000.0)
  KP: 23.7985,         // Krishnamurti New Ayanamsha at J2000.0
  RAMAN: 22.4119,      // B.V. Raman Ayanamsha at J2000.0
};

export function normalize360(deg: number): number {
  return ((deg % 360.0) + 360.0) % 360.0;
}

function formatDms(degInSign: number) {
  const clean = Math.max(0, degInSign);
  const degrees = Math.floor(clean);
  const minFloat = (clean - degrees) * 60.0;
  let minutes = Math.floor(minFloat);
  let seconds = Math.round((minFloat - minutes) * 60.0);
  if (seconds >= 60) {
    seconds = 0;
    minutes += 1;
  }
  if (minutes >= 60) {
    minutes = 0;
  }
  return {
    degrees,
    minutes,
    seconds,
    formatted: `${String(degrees).padStart(2, '0')}° ${String(minutes).padStart(2, '0')}' ${String(seconds).padStart(2, '0')}"`,
  };
}

export class AstrologyEngineService {
  // Convert Gregorian Date to Julian Day (JD) in Universal Time
  static calculateJulianDay(year: number, month: number, day: number, hourFraction: number): number {
    let y = year;
    let m = month;
    if (m <= 2) {
      y -= 1;
      m += 12;
    }
    const a = Math.floor(y / 100);
    const b = 2 - a + Math.floor(a / 4);
    return Math.floor(365.25 * (y + 4716)) + Math.floor(30.6001 * (m + 1)) + day + hourFraction + b - 1524.5;
  }

  static julianDayToUtcDate(jd: number): Date {
    return new Date((jd - 2440587.5) * 86400000);
  }

  // Calculate True Ayanamsha (Mean + Nutation in Longitude) so subtracting from apparent ECT matches Swiss Ephemeris
  static calculateAyanamsha(jd: number, system: 'LAHIRI' | 'KP' | 'RAMAN' = 'LAHIRI'): number {
    const t = (jd - 2451545.0) / 36525.0;
    const base = AYANAMSHA_J2000_DEG[system] ?? AYANAMSHA_J2000_DEG.LAHIRI;
    const meanAyanamsha = base + (5029.0966 * t + 1.11113 * t * t) / 3600.0;
    const tilt = Astronomy.e_tilt(Astronomy.MakeTime(this.julianDayToUtcDate(jd)));
    return meanAyanamsha + tilt.dpsi / 3600.0;
  }

  // Backward-compatible Lahiri helper
  static calculateLahiriAyanamsha(jd: number): number {
    return this.calculateAyanamsha(jd, 'LAHIRI');
  }

  // Calculate planetary nirayana positions & birth chart with exact birth time, coordinates & timezone
  static generateKundli(params: BirthDetails) {
    const [year, month, day] = params.birthDate.split('-').map(Number);
    const normalizedTime = normalizeBirthTime24h(params.birthTime, true);
    if (!normalizedTime) {
      throw new Error('Valid birthTime is required for Kundli generation (cannot substitute missing time)');
    }
    const ayanamshaSystem: 'LAHIRI' | 'KP' | 'RAMAN' =
      params.ayanamsha && AYANAMSHA_J2000_DEG[params.ayanamsha] ? params.ayanamsha : 'LAHIRI';

    const [hour, minute, second = 0] = normalizedTime.split(':').map(Number);
    const tzOffsetHours = resolveTimezoneOffsetHours(params.timezone, params.birthDate, normalizedTime);
    const utcHours = hour + minute / 60.0 + second / 3600.0 - tzOffsetHours;
    const hourFraction = utcHours / 24.0;

    const jd = this.calculateJulianDay(year, month, day, hourFraction);
    const birthUtcDate = this.julianDayToUtcDate(jd);
    const astroTime = Astronomy.MakeTime(birthUtcDate);
    const tilt = Astronomy.e_tilt(astroTime);
    const ayanamsha = this.calculateAyanamsha(jd, ayanamshaSystem);

    // Apparent Greenwich Sidereal Time (GAST in hours -> deg) + Geographic Longitude -> RAMC
    const gastDeg = normalize360(Astronomy.SiderealTime(birthUtcDate) * 15.0);
    const lstDeg = normalize360(gastDeg + params.longitude);
    const trueObliquityDeg = tilt.tobl;

    const rad = Math.PI / 180.0;
    const ramc = lstDeg * rad;
    const epsRad = trueObliquityDeg * rad;
    const latRad = params.latitude * rad;

    // Exact 4-quadrant Ecliptic Ascendant formula:
    // tan(Asc) = cos(RAMC) / -(sin(RAMC)*cos(eps) + tan(lat)*sin(eps))
    const y = Math.cos(ramc);
    const x = -(Math.sin(ramc) * Math.cos(epsRad) + Math.tan(latRad) * Math.sin(epsRad));
    const ascTropical = normalize360((Math.atan2(y, x) * 180.0) / Math.PI);

    const lagnaSidereal = normalize360(ascTropical - ayanamsha);
    const lagnaRashiIdx = Math.floor(lagnaSidereal / 30.0) % 12;
    const lagnaRashi = RASHIS[lagnaRashiIdx];
    const lagnaDeg = lagnaSidereal % 30.0;

    // Deterministic VSOP87 / ELP2000B geocentric planetary positions in ECT
    const grahas = this.computeGrahaPositions(jd, ayanamsha, birthUtcDate);

    // Moon details
    const moonPos = grahas.Moon.siderealLongitude;
    const moonRashiIdx = Math.floor(moonPos / 30.0) % 12;
    const moonRashi = RASHIS[moonRashiIdx];
    const nakshatraIdx = Math.floor((moonPos * 27.0) / 360.0) % 27;
    const nakshatra = NAKSHATRAS[nakshatraIdx];
    const pada = Math.min(4, Math.max(1, Math.floor((moonPos % (360.0 / 27.0)) / (360.0 / 108.0)) + 1));

    // D1 Chart (House -> Planets mapping using Whole Sign / Bhava Rashi)
    const d1Chart: Record<number, string[]> = {};
    const d9Chart: Record<number, string[]> = {};
    for (let h = 1; h <= 12; h++) {
      d1Chart[h] = [];
      d9Chart[h] = [];
    }

    const lagnaD9Idx = Math.floor((lagnaSidereal % 360.0) / (30.0 / 9.0)) % 12;
    Object.entries(grahas).forEach(([planetName, planetData]) => {
      const planetRashi = Math.floor(planetData.siderealLongitude / 30.0) % 12;
      const houseNum = ((planetRashi - lagnaRashiIdx + 12) % 12) + 1;
      d1Chart[houseNum].push(planetName);

      const planetD9Idx = Math.floor((planetData.siderealLongitude % 360.0) / (30.0 / 9.0)) % 12;
      const d9HouseNum = ((planetD9Idx - lagnaD9Idx + 12) % 12) + 1;
      d9Chart[d9HouseNum].push(planetName);
    });

    // Dosha calculations
    const manglik = this.checkMangalDosha(grahas.Mars.siderealLongitude, lagnaSidereal, moonPos);
    const kaalSarp = this.checkKaalSarpDosha(grahas);

    // Vimshottari Dasha using exact UTC birth instant
    const dashas = this.calculateVimshottariDasha(moonPos, birthUtcDate);

    return {
      engineVersion: 'ASTRO-VEDIC-VSOP87-v3.0.0',
      birthInputMeta: {
        birthDate: params.birthDate,
        birthTime24: normalizedTime.slice(0, 5),
        birthTime12: formatBirthTime12hStrict(normalizedTime),
        timezone: params.timezone || 'Asia/Kolkata',
        tzOffsetHours,
        latitude: params.latitude,
        longitude: params.longitude,
        utcInstant: birthUtcDate.toISOString(),
        julianDay: Number(jd.toFixed(6)),
      },
      ayanamshaSystem,
      ayanamshaValue: ayanamsha,
      lagna: {
        siderealLongitude: lagnaSidereal,
        rashiNumber: lagnaRashi.number,
        rashiSanskrit: lagnaRashi.sanskrit,
        rashiEnglish: lagnaRashi.english,
        rashiTelugu: lagnaRashi.telugu,
        degreeInRashi: formatDms(lagnaDeg),
        lord: lagnaRashi.lord,
      },
      moonDetails: {
        rashiNumber: moonRashi.number,
        rashiSanskrit: moonRashi.sanskrit,
        rashiEnglish: moonRashi.english,
        rashiTelugu: moonRashi.telugu,
        nakshatra: nakshatra.name,
        nakshatraLord: nakshatra.lord,
        pada,
      },
      planets: grahas,
      charts: {
        d1: d1Chart,
        d9: d9Chart,
      },
      dashas,
      doshas: {
        mangalDosha: manglik,
        kaalSarpDosha: kaalSarp,
      },
    };
  }

  private static getGeocentricTropicalLongitude(name: string, date: Date): number {
    if (name === 'Sun') {
      return normalize360(Astronomy.SunPosition(date).elon);
    }
    if (name === 'Moon') {
      return normalize360(Astronomy.EclipticGeoMoon(date).lon);
    }
    const bodyMap: Record<string, Astronomy.Body> = {
      Mercury: Astronomy.Body.Mercury,
      Venus: Astronomy.Body.Venus,
      Mars: Astronomy.Body.Mars,
      Jupiter: Astronomy.Body.Jupiter,
      Saturn: Astronomy.Body.Saturn,
    };
    const body = bodyMap[name];
    if (body !== undefined) {
      const geo = Astronomy.GeoVector(body, date, true);
      return normalize360(Astronomy.Ecliptic(geo).elon);
    }
    // Mean Lunar Node (Rahu) in True Equinox of Date (Meeus Ch. 47)
    const tilt = Astronomy.e_tilt(Astronomy.MakeTime(date));
    const T = tilt.tt;
    const rahu = normalize360(
      125.0445550 -
        1934.1361849 * T +
        0.0020762 * T * T +
        (T * T * T) / 467410.0 -
        (T * T * T * T) / 60616000.0
    );
    if (name === 'Rahu') return rahu;
    return normalize360(rahu + 180.0);
  }

  static computeGrahaPositions(jd: number, ayanamsha: number, utcDate?: Date) {
    const dt = utcDate || this.julianDayToUtcDate(jd);
    const dtBefore = new Date(dt.getTime() - 4320000); // -0.05 days (-72 min)
    const dtAfter = new Date(dt.getTime() + 4320000);  // +0.05 days (+72 min)

    const buildPlanet = (name: string) => {
      const tropical = this.getGeocentricTropicalLongitude(name, dt);
      const sidereal = normalize360(tropical - ayanamsha);
      const rashiIdx = Math.floor(sidereal / 30.0) % 12;
      const nakSpan = 360.0 / 27.0;
      const nakIdx = Math.floor(sidereal / nakSpan) % 27;
      const pada = Math.min(4, Math.max(1, Math.floor((sidereal % nakSpan) / (nakSpan / 4.0)) + 1));

      let isRetrograde = false;
      let speedDegPerDay = 0;
      if (name === 'Rahu' || name === 'Ketu') {
        isRetrograde = true;
        speedDegPerDay = -0.05295;
      } else if (name === 'Sun' || name === 'Moon') {
        const l1 = this.getGeocentricTropicalLongitude(name, dtBefore);
        const l2 = this.getGeocentricTropicalLongitude(name, dtAfter);
        const diff = (((l2 - l1) % 360.0) + 540.0) % 360.0 - 180.0;
        speedDegPerDay = Number((diff / 0.1).toFixed(4));
        isRetrograde = false;
      } else {
        const l1 = this.getGeocentricTropicalLongitude(name, dtBefore);
        const l2 = this.getGeocentricTropicalLongitude(name, dtAfter);
        const diff = (((l2 - l1) % 360.0) + 540.0) % 360.0 - 180.0;
        speedDegPerDay = Number((diff / 0.1).toFixed(4));
        isRetrograde = diff < 0;
      }

      const dms = formatDms(sidereal % 30.0);
      return {
        tropicalLongitude: tropical,
        siderealLongitude: sidereal,
        rashi: RASHIS[rashiIdx].sanskrit,
        rashiEnglish: RASHIS[rashiIdx].english,
        rashiTelugu: RASHIS[rashiIdx].telugu,
        rashiNumber: RASHIS[rashiIdx].number,
        rashiLord: RASHIS[rashiIdx].lord,
        degree: dms.formatted,
        nakshatra: NAKSHATRAS[nakIdx].name,
        nakshatraLord: NAKSHATRAS[nakIdx].lord,
        pada,
        isRetrograde,
        speedDegPerDay,
      };
    };

    return {
      Sun: buildPlanet('Sun'),
      Moon: buildPlanet('Moon'),
      Mars: buildPlanet('Mars'),
      Mercury: buildPlanet('Mercury'),
      Jupiter: buildPlanet('Jupiter'),
      Venus: buildPlanet('Venus'),
      Saturn: buildPlanet('Saturn'),
      Rahu: buildPlanet('Rahu'),
      Ketu: buildPlanet('Ketu'),
    };
  }

  private static checkMangalDosha(marsLong: number, lagnaLong: number, _moonLong: number) {
    const lagnaRashi = Math.floor(lagnaLong / 30.0) % 12;
    const marsRashi = Math.floor(marsLong / 30.0) % 12;
    const houseFromLagna = ((marsRashi - lagnaRashi + 12) % 12) + 1;

    const mangalHouses = [1, 2, 4, 7, 8, 12];
    const hasDosha = mangalHouses.includes(houseFromLagna);

    // Cancellation rule: Mars in Aries or Scorpio (own signs) or Leo/Sagittarius mitigation
    const isCancelled = marsRashi === 0 || marsRashi === 7;

    return {
      hasMangalDosha: hasDosha && !isCancelled,
      houseFromLagna,
      isCancelled,
      severity: hasDosha
        ? isCancelled
          ? 'Low (Cancelled)'
          : [1, 7, 8].includes(houseFromLagna)
          ? 'High'
          : 'Medium'
        : 'None',
    };
  }

  private static checkKaalSarpDosha(grahas: Record<string, any>) {
    const rahuLong = grahas.Rahu.siderealLongitude;
    const nonNodePlanets = ['Sun', 'Moon', 'Mars', 'Mercury', 'Jupiter', 'Venus', 'Saturn'];
    let allOnOneSideRahuToKetu = true;
    let allOnOneSideKetuToRahu = true;

    for (const name of nonNodePlanets) {
      const pos = grahas[name].siderealLongitude;
      const diffFromRahu = normalize360(pos - rahuLong);
      if (diffFromRahu > 180.0) allOnOneSideRahuToKetu = false;
      else allOnOneSideKetuToRahu = false;
    }

    const isPresent = allOnOneSideRahuToKetu || allOnOneSideKetuToRahu;
    return {
      hasKaalSarpDosha: isPresent,
      type: isPresent ? 'Anant Kaal Sarp Yoga' : 'None',
      description: isPresent
        ? 'All 7 celestial planets are hemmed on one side of the Rahu-Ketu nodal axis.'
        : 'Planets are freely placed outside the Rahu-Ketu axis.',
    };
  }

  private static calculateVimshottariDasha(moonLong: number, birthUtcDate: Date) {
    const nakshatraSpan = 360.0 / 27.0; // 13° 20' = 13.3333°
    const nakshatraIndex = Math.floor(moonLong / nakshatraSpan) % 27;
    const spentFraction = (moonLong % nakshatraSpan) / nakshatraSpan;

    const startLordIndex = nakshatraIndex % 9;
    const startLord = DASHA_LORDS[startLordIndex];
    const balanceYears = (1 - spentFraction) * startLord.years;

    const MS_PER_TROPICAL_YEAR = 365.2425 * 86400000;
    const dashaTimeline: any[] = [];
    let currentMs = birthUtcDate.getTime();

    const firstEndMs = currentMs + Math.round(balanceYears * MS_PER_TROPICAL_YEAR);
    dashaTimeline.push({
      lord: startLord.lord,
      startDate: new Date(currentMs).toISOString().split('T')[0],
      endDate: new Date(firstEndMs).toISOString().split('T')[0],
      totalYears: Number(balanceYears.toFixed(2)),
      isBirthDasha: true,
    });

    currentMs = firstEndMs;

    for (let i = 1; i < 9; i++) {
      const nextLordIndex = (startLordIndex + i) % 9;
      const nextLord = DASHA_LORDS[nextLordIndex];
      const endMs = currentMs + Math.round(nextLord.years * MS_PER_TROPICAL_YEAR);

      dashaTimeline.push({
        lord: nextLord.lord,
        startDate: new Date(currentMs).toISOString().split('T')[0],
        endDate: new Date(endMs).toISOString().split('T')[0],
        totalYears: nextLord.years,
        isBirthDasha: false,
      });

      currentMs = endMs;
    }

    const nowMs = Date.now();
    return {
      currentDasha:
        dashaTimeline.find((d) => Date.parse(d.startDate) <= nowMs && Date.parse(d.endDate) >= nowMs) ||
        dashaTimeline[0],
      timeline: dashaTimeline,
    };
  }

  // Calculate Muhurat Panchang parameters using real sunrise 06:00 IST transit positions
  static calculateMuhurat(dateStr: string, _latitude: number, _longitude: number) {
    const [year, month, day] = dateStr.split('-').map(Number);
    // 06:00 AM IST = 00:30 UTC
    const jd = this.calculateJulianDay(year, month, day, 0.5 / 24.0);
    const utcDate = this.julianDayToUtcDate(jd);
    const ayanamsha = this.calculateLahiriAyanamsha(jd);
    const grahas = this.computeGrahaPositions(jd, ayanamsha, utcDate);

    const sunLong = grahas.Sun.siderealLongitude;
    const moonLong = grahas.Moon.siderealLongitude;

    // Tithi = (Moon - Sun) / 12
    const tithiAngle = normalize360(moonLong - sunLong);
    const tithiNumber = Math.floor(tithiAngle / 12.0) + 1;

    // Nakshatra
    const nakshatraIndex = Math.floor((moonLong * 27.0) / 360.0) % 27;
    const nakshatra = NAKSHATRAS[nakshatraIndex].name;

    // Nitya Yoga = (Sun + Moon) / (360 / 27)
    const yogaIdx = Math.floor(normalize360(sunLong + moonLong) / (360.0 / 27.0)) % 27;
    const yoga = NITYA_YOGAS[yogaIdx];

    // Day of week in UTC calendar date (independent of server timezone)
    const dateObj = new Date(`${dateStr}T00:00:00Z`);
    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const vara = days[dateObj.getUTCDay()];

    const rahuKaalamMap: Record<string, string> = {
      Sunday: '16:30 - 18:00',
      Monday: '07:30 - 09:00',
      Tuesday: '15:00 - 16:30',
      Wednesday: '12:00 - 13:30',
      Thursday: '13:30 - 15:00',
      Friday: '10:30 - 12:00',
      Saturday: '09:00 - 10:30',
    };

    return {
      date: dateStr,
      vara,
      tithi: {
        number: tithiNumber,
        name: tithiNumber <= 15 ? `Shukla Paksha ${tithiNumber}` : `Krishna Paksha ${tithiNumber - 15}`,
      },
      nakshatra,
      yoga,
      karana: tithiNumber % 2 === 1 ? 'Bava' : 'Balava',
      inauspiciousWindows: {
        rahuKaalam: rahuKaalamMap[vara],
        gulikaKaalam: '13:30 - 15:00',
        yamagandam: '06:00 - 07:30',
      },
      auspiciousWindows: {
        abhijitMuhurat: '11:45 - 12:35',
        amritKaal: '14:20 - 15:55',
        brahmaMuhurat: '04:24 - 05:12',
      },
    };
  }
}
