/** The same review minimum gates public stars and quality matching. */
export const MIN_REVIEWS_FOR_RATING = 5;
export const minimumReviewsForRating = settings => settings?.shopLeaderboard?.minimumReviewsForStars ?? MIN_REVIEWS_FOR_RATING;
