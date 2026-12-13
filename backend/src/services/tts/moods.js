/** The agent's moods and how each server voice shows them; picked from the turn's intent. */
/**
 * How each mood sounds. Azure: prosody (rate, pitch, volume) and a speaking style if the voice
 * has it. Piper: `length` (its length_scale: above 1 slower) and `playback`, the page's playback
 * rate without pitch correction (above 1 brighter and a little quicker, below 1 graver).
 */
export const MOODS = {
  friendly: { rate: '+4%', pitch: '+4%', volume: 'default', styles: ['friendly', 'cheerful', 'chat'], length: 0.95, playback: 1.0 },
  neutral: { rate: '+0%', pitch: '+2%', volume: 'default', styles: ['chat', 'friendly'], length: 1.0, playback: 1.0 },
  reluctant: { rate: '-6%', pitch: '-2%', volume: 'default', styles: ['friendly', 'chat'], length: 1.08, playback: 0.97 },
  firm: { rate: '-8%', pitch: '-4%', volume: 'loud', styles: ['serious'], length: 1.08, playback: 0.96 },
  serious: { rate: '-12%', pitch: '-6%', volume: 'loud', styles: ['serious'], length: 1.15, playback: 0.95 },
  happy: { rate: '+8%', pitch: '+8%', volume: 'loud', styles: ['cheerful', 'excited', 'friendly'], length: 0.9, playback: 1.05 },
  calm: { rate: '-5%', pitch: '-2%', volume: 'default', styles: ['calm', 'gentle', 'friendly'], length: 1.05, playback: 0.98 },
  sorry: { rate: '-6%', pitch: '-3%', volume: 'soft', styles: ['empathetic', 'sad', 'gentle'], length: 1.1, playback: 0.97 },
};

/** The mood for a turn's intent (an engine action, an order step or a fixed line). */
export function moodFor(intent) {
  switch (intent) {
    case 'greeting':
    case 'catalog':
    case 'faq':
    case 'are_you_ai':
    case 'customer_identified':
    case 'which_product':
    case 'clarify':
      return 'friendly';
    case 'counter':
      return 'reluctant';
    case 'hold':
      return 'firm';
    case 'final_offer':
      return 'serious';
    case 'accept':
    case 'order_booked':
      return 'happy';
    case 'walk_away_ok':
    case 'order_cancelled':
      return 'calm';
    case 'busy':
    case 'unavailable':
    case 'time_up':
    case 'escalate':
    case 'reprompt':
    case 'order_no_contact':
      return 'sorry';
    default:
      return 'neutral';
  }
}
