console.log("Starting slow script");
setTimeout(() => {
  console.log("This should not be reached if timeout works");
}, 10000);
