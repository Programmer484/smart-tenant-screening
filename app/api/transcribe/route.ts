import { NextResponse } from 'next/server';
import { recordWhisperUsage, resolveLandlordForProperty } from '@/lib/usage-recorder';

export async function POST(req: Request) {
  try {
    const formData = await req.formData();
    const file = formData.get('file') as Blob;
    const propertyId = (formData.get('propertyId') as string | null) || null;
    const durationStr = formData.get('duration_seconds') as string | null;
    const durationSeconds = durationStr ? parseFloat(durationStr) : 0;

    if (!file) {
      return NextResponse.json({ error: 'No audio file provided' }, { status: 400 });
    }

    const openaiFormData = new FormData();
    openaiFormData.append('file', file, 'audio.webm');
    openaiFormData.append('model', 'whisper-1');

    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      console.error('OPENAI_API_KEY is missing');
      return NextResponse.json({ error: 'OpenAI API key not configured' }, { status: 500 });
    }

    const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
      },
      body: openaiFormData,
    });

    const data = await response.json();
    if (!response.ok) {
      console.error('OpenAI API error:', data);
      throw new Error(data.error?.message || 'Failed to transcribe');
    }

    if (propertyId && durationSeconds > 0) {
      const landlordId = await resolveLandlordForProperty(propertyId);
      if (landlordId) {
        void recordWhisperUsage({
          userId: landlordId,
          propertyId,
          audioSeconds: durationSeconds,
        });
      }
    }

    return NextResponse.json({ text: data.text });
  } catch (error) {
    console.error('Transcription error:', error);
    return NextResponse.json({ error: 'Transcription failed' }, { status: 500 });
  }
}
