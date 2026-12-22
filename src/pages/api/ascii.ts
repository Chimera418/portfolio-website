import type { APIRoute } from 'astro';

export const GET: APIRoute = async ({ request }) => {
  const url = new URL(request.url);
  const text = (url.searchParams.get('text') || 'Hello').slice(0, 200);
  const rawFont = (url.searchParams.get('font') || 'Graffiti').slice(0, 64);
  const font = /^[a-zA-Z0-9 _-]+$/.test(rawFont) ? rawFont : 'Graffiti';

  try {
    const response = await fetch(`https://asciified.thelicato.io/api/v2/ascii?text=${encodeURIComponent(text)}&font=${encodeURIComponent(font)}`);
    if (!response.ok) {
      return new Response('Error fetching from upstream API', {
        status: response.status,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' },
      });
    }
    const asciiText = await response.text();

    return new Response(asciiText, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
      }
    });
  } catch (err) {
    console.error('ASCII API Proxy Error:', err);
    return new Response('Error fetching ASCII art', {
      status: 500,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' },
    });
  }
};

