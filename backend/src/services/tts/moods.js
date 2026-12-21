/**
 * The agent's moods and how the voice shows them, picked from the turn's intent.
 *
 * The free Edge voice accepts prosody only (speed, pitch, volume); it refuses speaking styles
 * such as "cheerful" or "whispering". So each mood is made from prosody:
 *   smile   a little faster and higher: good news, a deal, a warm welcome
 *   soft    slower, lower and much quieter, close to a whisper: an apology, a quiet aside
 *   firm    slower and lower: the price will not move
 */
export const MOODS = {
  neutral: { rate: '+0%', pitch: '+0%', volume: 'default' },
  friendly: { rate: '+4%', pitch: '+4%', volume: 'default' },
  smile: { rate: '+8%', pitch: '+8%', volume: 'default' },
  reluctant: { rate: '-5%', pitch: '-2%', volume: 'default' },
  firm: { rate: '-10%', pitch: '-6%', volume: 'default' },
  calm: { rate: '-5%', pitch: '-2%', volume: 'default' },
  soft: { rate: '-12%', pitch: '-6%', volume: '-45%' },
};

/** The mood for a turn's intent (an engine action, an order step or a fixed line). */
export function moodFor(intent) {
  switch (intent) {
    case 'greeting':
    case 'catalog':
    case 'faq':
    case 'are_you_ai':
    case 'which_product':
    case 'clarify':
    case 'product_details':
    case 'ask_contact':
    case 'order_contact':
    case 'order_confirm':
    case 'order_fix':
      return 'friendly';
    case 'customer_identified':
    case 'accept':
    case 'order_booked':
    case 'add_to_order':
      return 'smile';
    case 'counter':
    case 'push':
      return 'reluctant';
    case 'hold':
    case 'final_offer':
      return 'firm';
    case 'walk_away_ok':
    case 'order_cancelled':
    case 'ask_final_price':
    case 'owner_review':
      return 'calm';
    case 'busy':
    case 'unavailable':
    case 'time_up':
    case 'escalate':
    case 'reprompt':
    case 'order_no_contact':
      return 'soft';
    default:
      return 'neutral';
  }
}
