export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { imageData, mimeType } = req.body;
    if (!imageData || !mimeType) return res.status(400).json({ error: 'Missing imageData or mimeType' });

    const buffer = Buffer.from(imageData, 'base64');
    const ext = mimeType.split('/')[1] || 'jpg';
    const votes = [];

    // --- 1. AI or Not ---
    try {
      const formData = new FormData();
      formData.append('image', new Blob([buffer], { type: mimeType }), 'image.' + ext);
      const r = await fetch('https://api.aiornot.com/v2/image/sync?only[]=ai_generated', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + process.env.AIORNOT_API_KEY },
        body: formData
      });
      const d = await r.json();
      const ag = d.report?.ai_generated;
      if (ag) votes.push({ source: 'AI or Not', isAI: ag.verdict === 'ai', confidence: (ag.ai?.confidence || 0) * 100 });
    } catch {}

    // --- 2. Hive v3 API ---
    try {
      const r2 = await fetch('https://api.thehive.ai/api/v3/hive/ai-generated-and-deepfake-content-detection', {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + process.env.HIVE_API_KEY,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          input: [{ media_base64: 'data:' + mimeType + ';base64,' + imageData }]
        })
      });
      const d2 = await r2.json();
      const classes = d2.output?.[0]?.classes || [];
      const aiClass = classes.find(c => c.class === 'ai_generated');
      if (aiClass !== undefined) {
        votes.push({ source: 'Hive', isAI: aiClass.value >= 0.5, confidence: aiClass.value * 100 });
      } else {
        const err = d2.error || d2.message || d2.detail || 'no-classes';
        votes.push({ source: 'Hive[' + String(err).slice(0, 30) + ']', isAI: false, confidence: 0 });
      }
    } catch (e) {
      votes.push({ source: 'Hive[' + e.message.slice(0, 30) + ']', isAI: false, confidence: 0 });
    }

    // --- 3. Gemini vote ---
    try {
      const r3 = await fetch(
        `https://generativelanguage.googleapis.com/v1/models/gemini-2.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: 'Is this image AI generated or a real photograph? Reply with one word: AI or REAL' }, { inline_data: { mime_type: mimeType, data: imageData } }] }],
            generationConfig: { maxOutputTokens: 10, temperature: 0.0 }
          })
        }
      );
      const d3 = await r3.json();
      const answer = (d3?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim().toUpperCase();
      if (answer.includes('AI') || answer.includes('REAL')) {
        votes.push({ source: 'Gemini', isAI: answer.includes('AI'), confidence: 70 });
      }
    } catch {}

    // --- Tally ---
    const aiVotes = votes.filter(v => v.isAI).length;
    const isAI = aiVotes > votes.filter(v => !v.isAI).length;
    const avgAIConf = votes.length > 0
      ? votes.reduce((sum, v) => sum + (v.isAI ? v.confidence : 100 - v.confidence), 0) / votes.length
      : 50;
    const aiScore = isAI ? Math.min(95, Math.max(55, Math.round(avgAIConf))) : Math.min(45, Math.max(5, Math.round(avgAIConf)));
    const realScore = 100 - aiScore;
    const verdict = aiScore >= 60 ? 'AI_GENERATED' : aiScore <= 40 ? 'AUTHENTIC' : 'UNCERTAIN';

    // --- Gemini explanation ---
    const geminiPrompt = `A specialized AI detection system classified this image as ${isAI ? 'AI GENERATED' : 'AUTHENTIC'} (${aiVotes} of ${votes.length} detectors agreed).

Examine the image and write exactly 4 bullet points explaining specific visual evidence.
${isAI ? 'Focus on: skin texture, fingers/hands, hair, facial symmetry, background, lighting, eyes.' : 'Focus on: film grain, skin imperfections, depth of field, shadow consistency, background detail.'}

Format as exactly 4 lines starting with a dash:
- [area]: [observation]
- [area]: [observation]
- [area]: [observation]
- [area]: [observation]

Then one line starting with SUMMARY:`;

    const geminiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1/models/gemini-2.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: geminiPrompt }, { inline_data: { mime_type: mimeType, data: imageData } }] }],
          generationConfig: { maxOutputTokens: 1024, temperature: 0.0 }
        })
      }
    );

    const geminiData = await geminiRes.json();
    const raw = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || '';

    let indicators = [{ type: 'neutral', text: 'Detectors: ' + votes.map(v => v.source + ' → ' + (v.isAI ? 'AI' : 'Real')).join(' | ') }];
    let summary = isAI ? 'This image was likely generated by an AI model.' : 'This image appears to be authentic.';

    if (raw) {
      const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);
      const bullets = lines.filter(l => l.startsWith('-')).map(l => l.replace(/^-\s*/, '').trim()).filter(l => l.length > 10).slice(0, 4);
      const summaryLine = lines.find(l => l.startsWith('SUMMARY:'));
      if (bullets.length > 0) {
        indicators = [
          { type: 'neutral', text: 'Detectors: ' + votes.map(v => v.source + ' → ' + (v.isAI ? 'AI' : 'Real')).join(' | ') },
          ...bullets.map(text => ({ type: isAI ? 'ai' : 'real', text }))
        ];
      }
      if (summaryLine) summary = summaryLine.replace('SUMMARY:', '').trim();
    }

    return res.status(200).json({ verdict, confidence: Math.max(aiScore, realScore), ai_probability: aiScore, authentic_probability: realScore, indicators, summary });

  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
