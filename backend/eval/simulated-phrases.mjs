/**
 * What the simulated callers say (eval/simulated-callers.mjs). Two separate sets, both written before the
 * first run: A for finding bugs, B only for the final count. $ = item, # = quantity with unit, @ = price.
 */
export const PHRASES = {
  A: {
    ask: ['What is the rate for # of $?', 'I need # of $, what is your best price?', 'How much for # $?', 'Hi, I want to buy # of $.', 'Can you give me a price on # of $?', '#, $, what rate?', 'I am looking for $, around #.'],
    askOnly: ['What is the price of $?', 'Do you have $?', 'How much is $?'],
    qty: ['I need #.', '#', 'Around #, please.', 'Let us say #.'],
    offer: ['Can you do @?', 'That is too costly, give me @.', 'Make it @ and I will take it.', 'How about @ rupees?', '@ is my offer.'],
    push: ['That is too much, can you reduce it?', 'Any discount?', 'Can you go lower?', 'What is your last price?'],
    accept: ['Okay, done.', 'Okay, I will take it.', 'Yes, that works for me.', 'Fine, deal.', 'Alright, book it.', 'Sounds good.'],
    yes: ['Yes, book it.', 'Yes.', 'Yes please.', 'Correct.', 'Yeah, go ahead.', 'That is right.'],
    both: ['My name is & and my number is %.', 'This is &, my number is %.', '&, %.', 'Sure, I am &. My mobile is %.'],
    name: ['&', 'My name is &.', 'It is &.'],
    phone: ['%', 'My number is %.', 'It is %.', 'Sure, %.'],
    changeQty: ['Actually, make it # instead.', 'Sorry, I need # not that much.', 'Wait, change that to #.', 'Can you make it #?'],
    switchItem: ['Actually no, I want $ instead, #.', 'Leave that. What is the rate for # of $?', 'Sorry, I changed my mind, give me # of $.'],
    second: ['I also need # of $.', 'And # of $, how much?', 'Also add # of $.'],
    remove: ['Please remove the $ from my order.', 'Take the $ off the bill.', 'I do not want the $ any more.'],
    cancel: ['No, cancel it.', 'Cancel the order please.', 'Sorry, I do not want it any more, cancel.'],
    final: ['My final price is @.', '@, that is the most I can pay.', 'I can only do @.'],
    warranty: ['How many years of warranty on the $?', 'What is the warranty of the $?'],
    expiry: ['What is the expiry date of the $?', 'When does the $ expire?'],
    brand: ['Which company makes the $?', 'What brand is the $?'],
    bye: ['No, that is all, thank you.', 'Okay, thanks, bye.'],
    wrong: ['No, I said # of $.', 'Not that, # of $ please.'],
    aside: ['Um, one second.', 'Hello, can you hear me?', 'Is the quality good?', 'Hmm, let me think.'],
  },
  B: {
    ask: ["What's your rate on $ if I take #?", "I'd like to order # of $.", 'Give me your price for # of $ please.', 'Quote me # $.', 'We want # of $ for our shop, what will it cost?', "I'm interested in $. I would need #.", 'Tell me the $ price for #.'],
    askOnly: ["What's $ going for?", 'Tell me the rate of $.', 'Have you got $?'],
    qty: ["I'll need #.", '# should be enough.', 'Give me #.', "It's for #."],
    offer: ["I'll pay @.", 'Would you take @?', "I'm thinking more like @.", 'My budget is @ each.', "Let's settle at @.", 'No, @ is what I can do.'],
    push: ["That's expensive, come down a bit.", "What's the best you can do?", 'Could you make it cheaper?', 'Is that your lowest?'],
    accept: ["Alright, I'll go with that.", "That's fine, let's do it.", 'Perfect, I will take that.', 'Okay, agreed.', "Yes, let's go ahead.", 'Good, confirm it.'],
    yes: ['Yes, confirm.', "Yep, that's correct.", 'Yes, go ahead and book.', 'Sure, book it.', 'Yes, all correct.', 'Please book it.'],
    both: ["I'm &, and you can reach me on %.", 'Name is &, number %.', "It's & here, % is my number.", 'You can write &. The phone number is %.'],
    name: ["I'm &.", '& here.', 'Write &.'],
    phone: ['The number is %.', "It's %.", '% is my number.', 'Note it down, %.'],
    changeQty: ['Hold on, I want # now.', "On second thought, let's do #.", 'Change the quantity to #, please.', "Sorry, it should be #."],
    switchItem: ["Forget that one, I'd rather have # of $.", 'No, not this. I need # of $.', "Let's do $ instead, #."],
    second: ['One more thing, # of $.', "I'd like # of $ too.", 'Can I also get # of $?'],
    remove: ["Drop the $, I don't need it.", 'Can you remove $ from the order?', 'Leave out the $ please.'],
    cancel: ["Actually, I don't want this order.", 'Please cancel.', 'No, forget it, cancel everything.'],
    final: ["@ is the highest I'll go.", 'Final offer from me, @.', "I can't pay more than @."],
    warranty: ['Does the $ come with a warranty?', 'How long is the guarantee on the $?'],
    expiry: ['What is the best before date on the $?', 'How long is the shelf life of the $?'],
    brand: ['Who is the maker of the $?', 'Which brand of $ do you have?'],
    bye: ["That's everything, thanks.", 'Nothing else, goodbye.'],
    wrong: ["That's not what I asked, I want # of $.", 'No no, $, #.'],
    aside: ['Just a moment please.', 'Are you there?', 'Is it good quality?', 'Okay, let me check with my partner.'],
  },
};

/** How callers name each item (each caller keeps to one). */
export const ITEM_WORDS = {
  A: {
    'ST-RICE-25': ['basmati rice', 'rice', 'basmati'], 'ST-ATTA-10': ['wheat flour', 'atta', 'flour'], 'ST-DAL-25': ['toor dal', 'dal'], 'ST-SUGAR-50': ['sugar'],
    'PK-OIL-1': ['sunflower oil', 'oil'], 'PK-TEA-250': ['tea', 'tea leaves'], 'PK-SOAP-4': ['soap', 'bath soap'], 'PK-BISCUIT': ['biscuits'],
    'EL-TV-43': ['43 inch TV', 'TV', 'smart TV'], 'EL-FRIDGE': ['refrigerator', 'fridge'], 'EL-FAN': ['ceiling fan', 'fan'], 'EL-MIXER': ['mixer grinder', 'mixer'],
  },
  B: {
    'ST-RICE-25': ['basmati', 'basmati rice', 'your rice'], 'ST-ATTA-10': ['wheat flour', 'chakki atta', 'atta flour'], 'ST-DAL-25': ['toor daal', 'tur dal'], 'ST-SUGAR-50': ['white sugar', 'sugar'],
    'PK-OIL-1': ['cooking oil', 'refined oil'], 'PK-TEA-250': ['chai', 'tea packets'], 'PK-SOAP-4': ['bath soap', 'soap packs'], 'PK-BISCUIT': ['biscuit packets', 'family pack biscuits'],
    'EL-TV-43': ['television', 'LED TV', '43 inch smart TV'], 'EL-FRIDGE': ['fridge', '250 litre refrigerator'], 'EL-FAN': ['ceiling fan', 'fan'], 'EL-MIXER': ['mixie', 'grinder', 'mixer'],
  },
};
export const NAMES = { A: ['Rahul', 'Priya', 'John', 'Fatima', 'Grace', 'Suresh Patil', 'Wei', 'Anita'], B: ['Vikram', 'Sarah', 'Meena Joshi', 'David', 'Chidi', 'Lakshmi', 'Imran', 'Emily'] };
