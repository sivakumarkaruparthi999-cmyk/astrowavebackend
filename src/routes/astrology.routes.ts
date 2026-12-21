import { Router, Request, Response } from 'express';
import { AstrologyEngineService } from '../services/astrology.service.js';
import { HoroscopeService, normalizeZodiacSign, getIstDateString } from '../services/horoscope.service.js';
import { normalizeBirthTime24h } from '../utils/birth-time.js';

const router = Router();

// 1. Generate Kundli
router.post('/kundli/generate', (req: Request, res: Response): void => {
  try {
    const { name, gender, birth_date, birth_time, birth_place, latitude, longitude, timezone, ayanamsha, birth_time_unknown } = req.body;

    if (!name || !birth_date || !birth_place || latitude === undefined || longitude === undefined) {
      res.status(400).json({ success: false, error: 'Missing required birth parameters' });
      return;
    }

    if (typeof birth_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(birth_date) || isNaN(Date.parse(birth_date))) {
      res.status(400).json({ success: false, error: 'Invalid birth_date format (expected YYYY-MM-DD)' });
      return;
    }

    const normalizedTime = birth_time ? normalizeBirthTime24h(birth_time, true) : null;
    if (!normalizedTime) {
      res.status(400).json({
        success: false,
        error: birth_time_unknown
          ? 'Birth time is marked unknown. Please enter an approximate or exact birth time (e.g. 06:30 or 06:30 AM) to generate an accurate Lagna chart.'
          : 'Invalid or missing birth_time (expected HH:mm or hh:mm AM/PM)',
      });
      return;
    }

    const lat = Number(latitude);
    const lng = Number(longitude);
    if (isNaN(lat) || lat < -90 || lat > 90) {
      res.status(400).json({ success: false, error: 'Invalid latitude (must be a valid number between -90 and 90)' });
      return;
    }
    if (isNaN(lng) || lng < -180 || lng > 180) {
      res.status(400).json({ success: false, error: 'Invalid longitude (must be a valid number between -180 and 180)' });
      return;
    }

    const data = AstrologyEngineService.generateKundli({
      name,
      gender,
      birthDate: birth_date,
      birthTime: normalizedTime,
      birthPlace: birth_place,
      latitude: lat,
      longitude: lng,
      timezone: timezone || 'Asia/Kolkata',
      ayanamsha: ayanamsha || 'LAHIRI',
    });

    res.status(200).json({
      success: true,
      data,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

// 2. Interpret Chart
router.post('/interpret', (req: Request, res: Response): void => {
  try {
    const { lagna, moon_rashi, current_dasha, doshas } = req.body;

    res.status(200).json({
      success: true,
      data: {
        summary: `Birth chart with Lagna in ${lagna?.rashiEnglish || 'Aries'} and Moon in ${moon_rashi?.rashiEnglish || 'Taurus'}.`,
        personality: 'Strong leadership traits, intuitive decision making, and deep spiritual inclination.',
        careerRecommendation: 'Recommended fields: Advisory, Technology, Finance, Spiritual leadership.',
        dashaInfluence: `Currently undergoing ${current_dasha?.lord || 'Venus'} Mahadasha promoting growth and stability.`,
        doshaAnalysis: doshas?.mangalDosha?.hasMangalDosha
          ? 'Mild Mangal Dosha present. Performing Tuesday prayers or Hanuman Chalisa recitation is auspicious.'
          : 'No major malefic planetary afflictions detected.',
        disclaimer: 'Astrological interpretations are advisory and non-deterministic guidance tools.',
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

// 3. Muhurat Calculate
router.post('/muhurat/calculate', (req: Request, res: Response): void => {
  try {
    const { date, latitude = 28.6139, longitude = 77.2090 } = req.body;
    const dateStr = date || new Date().toISOString().split('T')[0];

    if (typeof dateStr !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || isNaN(Date.parse(dateStr))) {
      res.status(400).json({ success: false, error: 'Invalid date format (expected YYYY-MM-DD)' });
      return;
    }
    const lat = Number(latitude);
    const lng = Number(longitude);
    if (isNaN(lat) || lat < -90 || lat > 90) {
      res.status(400).json({ success: false, error: 'Invalid latitude (must be a valid number between -90 and 90)' });
      return;
    }
    if (isNaN(lng) || lng < -180 || lng > 180) {
      res.status(400).json({ success: false, error: 'Invalid longitude (must be a valid number between -180 and 180)' });
      return;
    }

    const data = AstrologyEngineService.calculateMuhurat(dateStr, lat, lng);
    res.status(200).json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

// 4. Daily Horoscope (All 12 signs or single sign, strictly keyed by IST date & sign)
router.get('/horoscope', async (req: Request, res: Response): Promise<void> => {
  try {
    const dateParam = typeof req.query.date === 'string' && req.query.date.trim() ? req.query.date.trim() : undefined;
    if (dateParam && (!/^\d{4}-\d{2}-\d{2}$/.test(dateParam) || isNaN(Date.parse(dateParam)))) {
      res.status(400).json({ success: false, error: 'Invalid date parameter (expected YYYY-MM-DD)' });
      return;
    }

    const signParam = typeof req.query.sign === 'string' && req.query.sign.trim() ? req.query.sign.trim() : null;
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Vary', 'Accept-Language');

    if (signParam) {
      if (!normalizeZodiacSign(signParam)) {
        res.status(400).json({ success: false, error: `Unknown zodiac sign: ${signParam}` });
        return;
      }
      const record = await HoroscopeService.getDailyHoroscope(signParam, dateParam);
      res.status(200).json({ success: true, data: record });
      return;
    }

    const all = await HoroscopeService.getAllDailyHoroscopes(dateParam);
    res.status(200).json({
      success: true,
      dateIst: all.dateIst,
      timezone: all.timezone,
      data: all.signs,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

router.get('/horoscope/:sign', async (req: Request, res: Response): Promise<void> => {
  try {
    const { sign } = req.params;
    const dateParam = typeof req.query.date === 'string' && req.query.date.trim() ? req.query.date.trim() : undefined;
    if (dateParam && (!/^\d{4}-\d{2}-\d{2}$/.test(dateParam) || isNaN(Date.parse(dateParam)))) {
      res.status(400).json({ success: false, error: 'Invalid date parameter (expected YYYY-MM-DD)' });
      return;
    }

    if (!normalizeZodiacSign(sign)) {
      res.status(400).json({ success: false, error: `Unknown zodiac sign: ${sign}` });
      return;
    }

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    const record = await HoroscopeService.getDailyHoroscope(sign, dateParam || getIstDateString());
    res.status(200).json({ success: true, data: record });
  } catch (err) {
    res.status(500).json({ success: false, error: (err as Error).message });
  }
});

export default router;
