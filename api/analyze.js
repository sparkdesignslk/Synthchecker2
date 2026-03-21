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

    // --- 2. Hive Moderation ---
    try {
      const formData2 = new FormData();
      formData2.append('image', new Blob([buffer], { type: mimeType }), 'image.' + ext);
      const r2 = await fetch('https://api.thehive.ai/api/v2/task/sync', {
        method: 'POST',
        headers: { 'Authorization': 'token ' + process.env.HIVE_API_KEY },
        body: formData2
      });
      const d2 = await r2.json();
      // Show full raw response in vote source for debugging
      const classes = d2.status?.[0]?.response?.output?.[0]?.classes || [];
      const aiClass = classes.find(c => c.class === 'ai_generated');
      const notAiClass = classes.find(c => c.class === 'not_ai_generated');
      if (aiClass || notAiClass) {
        const aiConf = aiClass?.score || 0;
        votes.push({ source: 'Hive', isAI: aiConf > 0.5, confidence: aiConf * 100 });
      } else {
        // Show first 3 class names and any error
        const classNames = classes.slice(0, 3).map(c => c.class).join(',');
        const errMsg = d2.error || d2.message || d2.detail || (classes.length === 0 ? 'no-classes' : classNames);
        votes.push({ source: 'Hive[' + errMsg.slice(0, 40) + ']', isAI: false, confidence: 0 });
      }
    } catch (e) {
      votes.push({ source: 'Hive[catch:' + e.message.slice(0, 30) + ']', isAI: false, confidence: 0 });
    }

    // --- 3. Gemini vision vote ---
    try {
      const votePrompt = `Look at this image. Is it AI generated or a real photograph? Reply with only one word: AI or REAL`;
      const r3 = await fetch(
        `https://generativelanguage.googleapis.com/v1/models/gemini-2.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: votePrompt }, { inline_data: { mime_type: mimeType, data: imageData } }] }],
            generationConfig: { maxOutputTokens: 10, temperature: 0.0 }
          })
        }
      );
      const d3 = await r3.json();
      const answer = d3?.candidates?.[0]?.content?.parts?.[0]?.text?.trim().toUpperCase() || '';
      if (answer.includes('AI') || answer.includes('REAL')) {
        votes.push({ source: 'Gemini', isAI: answer.includes('AI'), confidence: 70 });
      }
    } catch (e) { votes.push({ source: 'Hive-err', isAI: false, confidence: 0 }); console.log('HIVE ERR:', e.message); }

    // --- Tally votes ---
    const aiVotes = votes.filter(v => v.isAI).length;
    const realVotes = votes.filter(v => !v.isAI).length;
    const isAI = aiVotes > realVotes;
    const avgAIConf = votes.length > 0
      ? votes.reduce((sum, v) => sum + (v.isAI ? v.confidence : 100 - v.confidence), 0) / votes.length
      : 50;
    const aiScore = isAI ? Math.min(95, Math.max(55, Math.round(avgAIConf))) : Math.min(45, Math.max(5, Math.round(avgAIConf)));
    const realScore = 100 - aiScore;
    const verdict = aiScore >= 60 ? 'AI_GENERATED' : aiScore <= 40 ? 'AUTHENTIC' : 'UNCERTAIN';

    // --- 4. Gemini for explanation ---
    const geminiPrompt = `A specialized AI detection system classified this image as ${isAI ? 'AI GENERATED' : 'AUTHENTIC'} (${aiVotes} of ${votes.length} detectors agreed).

Examine the image and write exactly 4 bullet points explaining the specific visual evidence. Each bullet point should name a specific area of the image and what you observe there.

${isAI ? 'Focus on: skin texture, fingers/hands, hair, facial symmetry, background consistency, lighting, eyes, text in image.' : 'Focus on: film grain, skin imperfections, depth of field, shadow consistency, background detail, texture variation.'}

Format your response as exactly 4 lines, each starting with a dash:
- [area]: [observation]
- [area]: [observation]
- [area]: [observation]
- [area]: [observation]

Then on a new line write one sentence summary starting with SUMMARY:`;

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

    let indicators = [
      { type: 'neutral', text: 'Detectors: ' + votes.map(v => v.source + ' → ' + (v.isAI ? 'AI' : 'Real')).join(' | ') },
    ];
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

    return res.status(200).json({
      verdict,
      confidence: Math.max(aiScore, realScore),
      ai_probability: aiScore,
      authentic_probability: realScore,
      indicators,
      summary
    });

  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
