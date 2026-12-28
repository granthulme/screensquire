'use server';

export async function greet(_previous: string, form: FormData): Promise<string> {
  return `Hello, ${String(form.get('name') ?? '')}`;
}
